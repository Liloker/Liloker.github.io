// High-level iPhone decoder: raw PNG bytes in, verified ZIP bytes out. Reads V1 and V2.
//
//   openPng(bytes)              → { version: 1, header, payload } for V1 images (plaintext magic),
//                                 { version: 2, low } for everything else (a V2 candidate)
//   finishDecode(opened, pw)    → { filename, zipBytes, sha256 }   (GCM tag verified first)
//   decode(bytes, pw)           → both steps
//   inspect(bytes)              → { version, encrypted, bits, payloadLength, width, height, capacity }
import { MAX_PNG_FILE_BYTES } from './constants.js';
import { decryptPayload, deriveAesKey, sha256 } from './crypto.js';
import { fail, ImageVaultError } from './errors.js';
import { inflateBounded } from './inflate.js';
import { parseStructure } from './png.js';
import { capacity, parsePacket } from './protocol.js';
import { ChannelExtractor, ScanlineReconstructor } from './reconstruct.js';
import { decodeV2, LowBits } from './v2.js';

export const STAGE_LABELS = Object.freeze({
  read: '读取 PNG',
  extract: '读取图片数据',
  derive: '验证口令',
  decrypt: '解密',
  hash: '校验文件',
});

const yieldToEventLoop = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Signals "stop here" from inside the row callback once the payload is complete. */
class EarlyStop extends Error {}

/**
 * @param {Uint8Array} bytes
 * @param {{ onStage?: (s: string) => void, onProgress?: (fraction: number) => void,
 *           signal?: AbortSignal, fullValidation?: boolean }} [opts]
 */
export async function openPng(bytes, opts = {}) {
  const { onStage, onProgress, signal, fullValidation = true } = opts;
  const check = () => {
    if (signal && signal.aborted) throw fail('E_CANCELLED');
  };
  check();
  if (bytes.length > MAX_PNG_FILE_BYTES) throw fail('E_MEMORY', 'png file too large');
  onStage && onStage('read');
  const png = await parseStructure(bytes, { yieldFn: yieldToEventLoop });
  check();
  onStage && onStage('extract');
  const { width, height } = png;
  const expected = height * (1 + 3 * width);
  let extractor = new ChannelExtractor(width, height); // V1 reader; dropped once the magic is absent
  const low = new LowBits(width, height); // V2 reader input
  const recon = new ScanlineReconstructor(width, height, (row) => {
    if (extractor) {
      try {
        extractor.pushRow(row);
      } catch (err) {
        if (!(err instanceof ImageVaultError) || err.code !== 'E_NOT_STEGO') throw err;
        extractor = null;
      }
      if (extractor && !fullValidation && extractor.done) throw new EarlyStop();
    }
    low.pushRow(row);
  });
  try {
    await inflateBounded(png.idat, expected, (chunk) => recon.push(chunk), {
      signal,
      onProgress: onProgress ? (done) => onProgress(done / expected) : undefined,
    });
    recon.finish();
  } catch (err) {
    if (!(err instanceof EarlyStop)) throw err;
  }
  if (extractor && extractor.header) {
    const { header, payload } = extractor.result();
    return { version: 1, header, payload, width, height, needsPassword: header.encrypted };
  }
  return { version: 2, low, width, height, needsPassword: true };
}

export async function finishDecode(opened, password, { onStage, signal } = {}) {
  if (opened.version === 2) {
    const r = await decodeV2(opened.low, opened.width, opened.height, password, { digest: sha256, onStage, signal });
    if (signal && signal.aborted) throw fail('E_CANCELLED');
    return r;
  }
  const { header } = opened;
  let packet;
  if (header.encrypted) {
    if (!password) throw fail('E_PASSWORD_REQUIRED');
    onStage && onStage('derive');
    const key = await deriveAesKey(password, header.salt);
    if (signal && signal.aborted) throw fail('E_CANCELLED');
    onStage && onStage('decrypt');
    packet = await decryptPayload(key, header.nonce, opened.payload, header.raw);
  } else {
    packet = opened.payload;
  }
  if (signal && signal.aborted) throw fail('E_CANCELLED');
  onStage && onStage('hash');
  const result = await parsePacket(packet, sha256);
  if (signal && signal.aborted) throw fail('E_CANCELLED');
  return result;
}

export async function decode(bytes, password, opts = {}) {
  const opened = await openPng(bytes, opts);
  return finishDecode(opened, password, opts);
}

export function describe(opened) {
  const { header, width, height } = opened;
  if (opened.version === 2) return { version: 2, encrypted: true, width, height };
  return {
    version: header.version,
    encrypted: header.encrypted,
    bits: header.bitsPerChannel,
    payloadLength: header.payloadLength,
    width,
    height,
    capacity: capacity(width, height, header.bitsPerChannel),
  };
}

export async function inspect(bytes) {
  return describe(await openPng(bytes, { fullValidation: false }));
}

export { ImageVaultError };
