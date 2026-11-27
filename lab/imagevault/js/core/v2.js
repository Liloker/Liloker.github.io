// ImageVault V2 reader — the JavaScript twin of mac-encoder/imagevault/v2.py (docs/PROTOCOL_V2.md).
//
// The PNG rows are reduced to the low 2 bits of every channel (4 channels per byte), so a
// 30 MP image needs ~22 MB instead of 90 MB. Positions follow 128 + (A·i + B) mod N, walked
// incrementally (no multiplication, no 2^53 concerns).
import { KDF_ITERATIONS, PACKET_FIXED_LENGTH, TAG_LENGTH } from './constants.js';
import { passwordBytes } from './crypto.js';
import { fail } from './errors.js';
import { parsePacket } from './protocol.js';

export const SALT_CHANNELS = 128;
export const HEADER_LENGTH = 24; // 8-byte plaintext + 16-byte tag
export const HEADER_SLOTS = HEADER_LENGTH * 8;
export const V2_MAX_ZIP = 0xffffffff;
const GOLDEN = (Math.sqrt(5) - 1) / 2;
const ascii = (s) => new TextEncoder().encode(s);
const NONCE_HEADER = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
const NONCE_PAYLOAD = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2]);

export function capacity(width, height, bits) {
  if (bits !== 1 && bits !== 2) throw new RangeError('bits must be 1 or 2');
  const free = 3 * width * height - SALT_CHANNELS - HEADER_SLOTS;
  return free > 0 ? Math.floor((free * bits) / 8) : 0;
}

function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

export function stride(n) {
  if (n <= 2) return 1;
  let a = Math.max(1, Math.floor(n * GOLDEN + 0.5));
  while (gcd(a, n) !== 1) a += 1;
  return a % n || 1;
}

/** Collects the low 2 bits of every channel, row by row. */
export class LowBits {
  constructor(width, height) {
    this.count = 3 * width * height;
    this.packed = new Uint8Array(Math.ceil(this.count / 4));
    this.next = 0;
  }

  pushRow(row) {
    const p = this.packed;
    let ch = this.next;
    for (let k = 0; k < row.length; k++, ch++) p[ch >> 2] |= (row[k] & 3) << ((ch & 3) << 1);
    this.next = ch;
  }

  value(ch) {
    return (this.packed[ch >> 2] >> ((ch & 3) << 1)) & 3;
  }
}

/** Mapping walker over slots start, start+1, …; `p` is (A·slot + B) mod N for the next slot. */
export class Walker {
  constructor(n, a, b, start = 0) {
    this.n = n;
    this.a = a;
    this.p = Number((BigInt(a) * BigInt(start) + BigInt(b)) % BigInt(n));
  }

  next() {
    const ch = SALT_CHANNELS + this.p;
    this.p += this.a;
    if (this.p >= this.n) this.p -= this.n;
    return ch;
  }
}

function readBytes(low, walker, length, bits) {
  const out = new Uint8Array(length);
  const packed = low.packed;
  const { n, a } = walker;
  let p = walker.p;
  const per = 8 / bits;
  const mask = bits === 1 ? 1 : 3;
  for (let i = 0; i < length; i++) {
    let byte = 0;
    for (let k = 0; k < per; k++) {
      const ch = SALT_CHANNELS + p;
      byte = (byte << bits) | ((packed[ch >> 2] >> ((ch & 3) << 1)) & mask);
      p += a;
      if (p >= n) p -= n;
    }
    out[i] = byte;
  }
  walker.p = p;
  return out;
}

export function readSalt(low) {
  const salt = new Uint8Array(16);
  for (let i = 0; i < SALT_CHANNELS; i++) salt[i >> 3] |= (low.value(i) & 1) << (7 - (i & 7));
  return salt;
}

function subtle() {
  const s = globalThis.crypto && globalThis.crypto.subtle;
  if (!s) throw fail('E_BROWSER', 'crypto.subtle unavailable (needs a secure context)');
  return s;
}

/** master = PBKDF2(NFC password, salt, 600000) → { encKey (CryptoKey), encRaw?, posSeed (BigInt) } */
export async function deriveKeys(password, salt, { exportRaw = false } = {}) {
  const s = subtle();
  const base = await s.importKey('raw', passwordBytes(password), 'PBKDF2', false, ['deriveBits']);
  const master = new Uint8Array(
    await s.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: KDF_ITERATIONS }, base, 256),
  );
  return keysFromMaster(master, salt, { exportRaw });
}

export async function keysFromMaster(master, salt, { exportRaw = false } = {}) {
  const s = subtle();
  const hk = await s.importKey('raw', master, 'HKDF', false, ['deriveBits']);
  const hkdf = async (info, bytes) =>
    new Uint8Array(await s.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: ascii(info) }, hk, bytes * 8));
  const encRaw = await hkdf('IVLT-V2-ENC', 32);
  const seedBytes = await hkdf('IVLT-V2-POS', 8);
  const posSeed = new DataView(seedBytes.buffer).getBigUint64(0, true);
  const encKey = await s.importKey('raw', encRaw, 'AES-GCM', false, ['decrypt', 'encrypt']);
  return { master: exportRaw ? master : null, encRaw: exportRaw ? encRaw : null, encKey, posSeed };
}

export function mappingFor(width, height, posSeed) {
  const n = 3 * width * height - SALT_CHANNELS;
  if (n < HEADER_SLOTS) throw fail('E_READ', 'image too small');
  return { n, a: stride(n), b: Number(posSeed % BigInt(n)) };
}

async function gcmOpen(key, iv, data, aad, what) {
  try {
    return new Uint8Array(
      await subtle().decrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, key, data),
    );
  } catch {
    throw fail('E_READ', `${what} tag`);
  }
}

/**
 * Authenticate and decode a V2 image. Every failure (wrong password, not a V2 image,
 * modified data) is the single E_READ code, so the reader cannot be used as a password oracle.
 */
export async function decodeV2(low, width, height, password, { digest, onStage, signal } = {}) {
  if (!password) throw fail('E_PASSWORD_REQUIRED');
  const check = () => {
    if (signal && signal.aborted) throw fail('E_CANCELLED');
  };
  if (low.count < SALT_CHANNELS + HEADER_SLOTS) throw fail('E_READ', 'image too small');
  const salt = readSalt(low);
  onStage && onStage('derive');
  const { encKey, posSeed } = await deriveKeys(password, salt);
  check();
  onStage && onStage('decrypt');
  const { n, a, b } = mappingFor(width, height, posSeed);
  const walker = new Walker(n, a, b);
  const aadHeader = new Uint8Array(7 + 16);
  aadHeader.set(ascii('IVLT-V2'));
  aadHeader.set(salt, 7);
  const headerPlain = await gcmOpen(encKey, NONCE_HEADER, readBytes(low, walker, HEADER_LENGTH, 1), aadHeader, 'header');
  const view = new DataView(headerPlain.buffer);
  const bits = headerPlain[1];
  const length = view.getUint32(4, true);
  if (headerPlain[0] !== 2 || (bits !== 1 && bits !== 2) || view.getUint16(2, true) !== 0) {
    throw fail('E_READ', 'header fields');
  }
  if (length < PACKET_FIXED_LENGTH + 1 + TAG_LENGTH || length > capacity(width, height, bits)) {
    throw fail('E_READ', 'payload length');
  }
  const cipher = readBytes(low, walker, length, bits);
  check();
  const packet = await gcmOpen(encKey, NONCE_PAYLOAD, cipher, headerPlain, 'payload');
  onStage && onStage('hash');
  try {
    const result = await parsePacket(packet, digest, { maxZip: V2_MAX_ZIP });
    return { ...result, bits };
  } catch (err) {
    if (err && err.code === 'E_CANCELLED') throw err;
    throw fail('E_READ', 'packet');
  }
}
