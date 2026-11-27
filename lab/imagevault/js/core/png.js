// Strict PNG byte-stream parser (§7.2). No <canvas>, no image decoding by the browser:
// we walk the chunks ourselves, verify every length and CRC, and keep IDAT as views.
import { MAX_PIXELS, MAX_PNG_FILE_BYTES } from './constants.js';
import { crc32Update } from './crc32.js';
import { fail } from './errors.js';

export const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_CHUNK = 0x7fffffff;
const CRC_SLICE = 4 * 1024 * 1024;

function typeString(bytes, at) {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

function isLetter(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

/**
 * Validate the PNG container and return { width, height, idat: Uint8Array[] }.
 * `yieldFn` (optional, async) is awaited every few MiB so a UI can stay responsive.
 */
export async function parseStructure(bytes, { maxFileBytes = MAX_PNG_FILE_BYTES, maxPixels = MAX_PIXELS, yieldFn } = {}) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('expected Uint8Array');
  if (bytes.length > maxFileBytes) throw fail('E_MEMORY', 'png file too large');
  if (bytes.length < 8) throw fail('E_PNG_FORMAT', 'not a PNG signature');
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) throw fail('E_PNG_FORMAT', 'not a PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = bytes.length;
  let pos = 8;
  let width = null;
  let height = null;
  const idat = [];
  let idatState = 0; // 0 none, 1 in run, 2 finished
  let seenIend = false;
  let first = true;
  let sinceYield = 0;

  while (pos < n) {
    if (n - pos < 12) throw fail('E_PNG_FORMAT', 'truncated chunk');
    const length = view.getUint32(pos, false);
    if (length > MAX_CHUNK) throw fail('E_PNG_FORMAT', 'chunk length overflow');
    const end = pos + 12 + length;
    if (end > n) throw fail('E_PNG_FORMAT', 'truncated chunk data');
    for (let i = 0; i < 4; i++) if (!isLetter(bytes[pos + 4 + i])) throw fail('E_PNG_FORMAT', 'invalid chunk type');
    const type = typeString(bytes, pos + 4);

    // CRC over type + data, sliced so a 40 MB IDAT does not block the UI in one go.
    let crc = 0;
    for (let s = pos + 4; s < pos + 8 + length; s += CRC_SLICE) {
      const e = Math.min(pos + 8 + length, s + CRC_SLICE);
      crc = crc32Update(crc, bytes, s, e);
      sinceYield += e - s;
      if (yieldFn && sinceYield >= CRC_SLICE) {
        sinceYield = 0;
        await yieldFn();
      }
    }
    if (crc !== view.getUint32(pos + 8 + length, false)) throw fail('E_PNG_FORMAT', 'chunk crc mismatch');
    const body = bytes.subarray(pos + 8, pos + 8 + length);

    if (first) {
      if (type !== 'IHDR' || length !== 13) throw fail('E_PNG_FORMAT', 'IHDR must be the first chunk');
      first = false;
      width = view.getUint32(pos + 8, false);
      height = view.getUint32(pos + 12, false);
      const [depth, color, comp, filter, interlace] = body.subarray(8, 13);
      if (!(width > 0 && width <= MAX_CHUNK && height > 0 && height <= MAX_CHUNK)) {
        throw fail('E_PNG_FORMAT', 'invalid dimensions');
      }
      if (depth !== 8 || color !== 2 || comp !== 0 || filter !== 0 || interlace !== 0) {
        throw fail('E_PNG_FORMAT', 'only 8-bit RGB non-interlaced PNG is supported');
      }
      if (width * height > maxPixels) throw fail('E_MEMORY', 'too many pixels');
    } else if (type === 'IHDR') {
      throw fail('E_PNG_FORMAT', 'duplicate IHDR');
    } else if (type === 'IDAT') {
      if (idatState === 2) throw fail('E_PNG_FORMAT', 'IDAT chunks must be consecutive');
      idatState = 1;
      idat.push(body);
    } else if (type === 'IEND') {
      if (length !== 0) throw fail('E_PNG_FORMAT', 'IEND must be empty');
      seenIend = true;
      pos = end;
      break;
    } else {
      if (idatState === 1) idatState = 2;
      if (type === 'PLTE') {
        if (idatState) throw fail('E_PNG_FORMAT', 'PLTE after IDAT');
      } else if (bytes[pos + 4] >= 65 && bytes[pos + 4] <= 90) {
        throw fail('E_PNG_FORMAT', 'unsupported critical chunk');
      }
    }
    pos = end;
  }
  if (width === null) throw fail('E_PNG_FORMAT', 'missing IHDR');
  if (!seenIend) throw fail('E_PNG_FORMAT', 'missing IEND');
  if (pos !== n) throw fail('E_PNG_FORMAT', 'data after IEND');
  if (idat.length === 0) throw fail('E_PNG_FORMAT', 'missing IDAT');
  return { width, height, idat };
}
