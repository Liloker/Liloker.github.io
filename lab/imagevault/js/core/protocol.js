// ImageVault V1 header / packet rules — the JavaScript twin of imagevault/protocol.py.
import {
  FLAG_ENCRYPTED,
  HEADER_CHANNELS,
  HEADER_LENGTH,
  KDF_ITERATIONS,
  MAGIC,
  MAX_ENCRYPTED_PAYLOAD,
  MAX_NAME_BYTES,
  MAX_PLAIN_PAYLOAD,
  MAX_ZIP_BYTES,
  MIN_ENCRYPTED_PAYLOAD,
  MIN_NAME_BYTES,
  MIN_PLAIN_PAYLOAD,
  NONCE_LENGTH,
  PACKET_FIXED_LENGTH,
  SALT_LENGTH,
  TAG_LENGTH,
  VERSION,
} from './constants.js';
import { crc32 } from './crc32.js';
import { fail } from './errors.js';
import { isCanonicalFilename } from './filenames.js';

/** floor((3·W·H − 256)·b/8), computed without exceeding 2^53. */
export function capacity(width, height, bits) {
  if (bits !== 1 && bits !== 2) throw new RangeError('bits must be 1 or 2');
  if (!(width > 0 && height > 0)) return 0;
  const channels = 3 * width * height;
  if (channels <= HEADER_CHANNELS) return 0;
  return Math.floor(((channels - HEADER_CHANNELS) * bits) / 8);
}

export function payloadLengthFor(zipLength, nameBytes, encrypted) {
  return PACKET_FIXED_LENGTH + nameBytes + zipLength + (encrypted ? TAG_LENGTH : 0);
}

function allZero(bytes) {
  for (let i = 0; i < bytes.length; i++) if (bytes[i] !== 0) return false;
  return true;
}

/** Read a little-endian uint64 as a Number, or Infinity if it is ≥ 2^53. */
function readU64(view, offset) {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  if (hi >= 0x200000) return Infinity;
  return hi * 0x100000000 + lo;
}

/**
 * Validate and decode a 64-byte header. Never repairs anything (§8).
 * @param {Uint8Array} raw
 * @param {{width?: number, height?: number}} [dims]
 */
export function parseHeader(raw, dims = {}) {
  if (!(raw instanceof Uint8Array) || raw.length !== HEADER_LENGTH) throw fail('E_HEADER', 'header must be 64 bytes');
  for (let i = 0; i < MAGIC.length; i++) {
    if (raw[i] !== MAGIC[i]) throw fail('E_NOT_STEGO', 'magic mismatch');
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (view.getUint32(60, true) !== crc32(raw, 0, 60)) throw fail('E_HEADER', 'header crc mismatch');
  const version = raw[8];
  const bits = raw[9];
  const flags = raw[10];
  const headerLength = raw[11];
  if (version !== VERSION) throw fail('E_HEADER', 'unsupported version');
  if (bits !== 1 && bits !== 2) throw fail('E_HEADER', 'invalid bits_per_channel');
  if (flags & ~FLAG_ENCRYPTED & 0xff) throw fail('E_HEADER', 'unknown flags');
  if (headerLength !== HEADER_LENGTH) throw fail('E_HEADER', 'invalid header_length');
  const payloadLength = readU64(view, 12);
  const salt = raw.slice(20, 36);
  const nonce = raw.slice(36, 48);
  const iterations = view.getUint32(48, true);
  if (!allZero(raw.subarray(52, 60))) throw fail('E_HEADER', 'reserved bytes not zero');
  const encrypted = (flags & FLAG_ENCRYPTED) !== 0;
  let lo;
  let hi;
  if (encrypted) {
    if (iterations !== KDF_ITERATIONS) throw fail('E_HEADER', 'invalid kdf_iterations');
    lo = MIN_ENCRYPTED_PAYLOAD;
    hi = MAX_ENCRYPTED_PAYLOAD;
  } else {
    if (iterations !== 0 || !allZero(salt) || !allZero(nonce)) {
      throw fail('E_HEADER', 'unencrypted header with crypto fields');
    }
    lo = MIN_PLAIN_PAYLOAD;
    hi = MAX_PLAIN_PAYLOAD;
  }
  if (!(payloadLength >= lo && payloadLength <= hi)) throw fail('E_HEADER', 'payload_length out of range');
  if (dims.width !== undefined && dims.height !== undefined) {
    if (payloadLength > capacity(dims.width, dims.height, bits)) {
      throw fail('E_HEADER', 'payload_length exceeds image capacity');
    }
  }
  return {
    version,
    bitsPerChannel: bits,
    flags,
    encrypted,
    payloadLength,
    salt,
    nonce,
    kdfIterations: iterations,
    raw: raw.slice(),
  };
}

/** Build a header (used by the test-only JS encoder; salt/nonce are supplied by the caller). */
export function buildHeader({ bits, encrypted, payloadLength, salt, nonce }) {
  if (bits !== 1 && bits !== 2) throw new RangeError('bits must be 1 or 2');
  const h = new Uint8Array(HEADER_LENGTH);
  const view = new DataView(h.buffer);
  h.set(MAGIC, 0);
  h[8] = VERSION;
  h[9] = bits;
  h[10] = encrypted ? FLAG_ENCRYPTED : 0;
  h[11] = HEADER_LENGTH;
  view.setUint32(12, payloadLength >>> 0, true);
  view.setUint32(16, Math.floor(payloadLength / 0x100000000), true);
  if (encrypted) {
    if (!(salt instanceof Uint8Array) || salt.length !== SALT_LENGTH) throw new RangeError('salt must be 16 bytes');
    if (!(nonce instanceof Uint8Array) || nonce.length !== NONCE_LENGTH) throw new RangeError('nonce must be 12 bytes');
    h.set(salt, 20);
    h.set(nonce, 36);
    view.setUint32(48, KDF_ITERATIONS, true);
  }
  view.setUint32(60, crc32(h, 0, 60), true);
  return h;
}

/** Build a plaintext packet (test-only JS encoder). `sha256` is the raw 32-byte digest. */
export function buildPacket(zipBytes, filename, sha256) {
  if (!isCanonicalFilename(filename)) throw new RangeError('filename must be canonical');
  if (zipBytes.length > MAX_ZIP_BYTES) throw fail('E_ZIP_LIMIT');
  const name = new TextEncoder().encode(filename);
  const out = new Uint8Array(PACKET_FIXED_LENGTH + name.length + zipBytes.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, zipBytes.length >>> 0, true);
  view.setUint32(4, 0, true);
  view.setUint16(8, name.length, true);
  out.set(sha256, 10);
  out.set(name, PACKET_FIXED_LENGTH);
  out.set(zipBytes, PACKET_FIXED_LENGTH + name.length);
  return out;
}

const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Split an authenticated (or plaintext) packet and verify its SHA-256.
 * `digest(bytes)` must resolve to the raw SHA-256 of `bytes` (Web Crypto in the app).
 */
export async function parsePacket(packet, digest, { maxZip = MAX_ZIP_BYTES } = {}) {
  if (packet.length < PACKET_FIXED_LENGTH + MIN_NAME_BYTES) throw fail('E_HEADER', 'packet too short');
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const fileLength = readU64(view, 0);
  const nameLength = view.getUint16(8, true);
  if (nameLength < MIN_NAME_BYTES || nameLength > MAX_NAME_BYTES) throw fail('E_HEADER', 'invalid name_length');
  if (fileLength > maxZip) throw fail('E_HEADER', 'file_length over limit');
  if (PACKET_FIXED_LENGTH + nameLength + fileLength !== packet.length) throw fail('E_HEADER', 'packet length mismatch');
  let filename;
  try {
    filename = utf8Strict.decode(packet.subarray(PACKET_FIXED_LENGTH, PACKET_FIXED_LENGTH + nameLength));
  } catch {
    throw fail('E_HEADER', 'filename is not valid UTF-8');
  }
  if (!isCanonicalFilename(filename)) throw fail('E_HEADER', 'non-canonical filename');
  const zipBytes = packet.subarray(PACKET_FIXED_LENGTH + nameLength);
  const expected = packet.subarray(10, 42);
  const actual = await digest(zipBytes);
  let same = actual.length === 32;
  for (let i = 0; i < 32 && same; i++) same = actual[i] === expected[i];
  if (!same) throw fail('E_HASH', 'sha256 mismatch');
  return { filename, zipBytes, sha256: actual };
}
