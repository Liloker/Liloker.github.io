// PBKDF2-HMAC-SHA-256 (600000) + AES-256-GCM via the Web Crypto API (§5.1).
import { KDF_ITERATIONS, TAG_LENGTH } from './constants.js';
import { fail } from './errors.js';

function subtle() {
  const s = globalThis.crypto && globalThis.crypto.subtle;
  if (!s) throw fail('E_BROWSER', 'crypto.subtle unavailable (needs a secure context)');
  return s;
}

/** UTF-8 bytes of the NFC-normalised password — identical to the Python encoder. */
export function passwordBytes(password) {
  if (typeof password !== 'string') throw new TypeError('password must be a string');
  return new TextEncoder().encode(password.normalize('NFC'));
}

async function baseKey(password) {
  return subtle().importKey('raw', passwordBytes(password), 'PBKDF2', false, ['deriveBits', 'deriveKey']);
}

/** Non-extractable AES-GCM key for decryption (and encryption in the test encoder). */
export async function deriveAesKey(password, salt, usages = ['decrypt']) {
  const base = await baseKey(password);
  return subtle().deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: KDF_ITERATIONS },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    usages,
  );
}

/** Raw key bytes — only used by tests to compare against the published vector. */
export async function deriveKeyBytes(password, salt) {
  const base = await baseKey(password);
  const bits = await subtle().deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: KDF_ITERATIONS }, base, 256);
  return new Uint8Array(bits);
}

/** Authenticate-then-decrypt. Every failure maps to the single E_AUTH code (§5.3). */
export async function decryptPayload(key, nonce, payload, aad) {
  if (payload.length < TAG_LENGTH) throw fail('E_AUTH');
  try {
    const plain = await subtle().decrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 }, key, payload);
    return new Uint8Array(plain);
  } catch {
    throw fail('E_AUTH');
  }
}

export async function encryptPacket(key, nonce, packet, aad) {
  const out = await subtle().encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 }, key, packet);
  return new Uint8Array(out);
}

export async function sha256(bytes) {
  return new Uint8Array(await subtle().digest('SHA-256', bytes));
}

export function toHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}
