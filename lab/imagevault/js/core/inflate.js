// Bounded, streaming zlib inflate using the platform's DecompressionStream('deflate').
// Output is handed to `onChunk` piece by piece, so the full raw image is never held in memory,
// and inflation stops as soon as more bytes appear than IHDR allows (decompression bombs, T11).
import { fail } from './errors.js';

export function hasNativeInflate() {
  return typeof globalThis.DecompressionStream === 'function';
}

/**
 * @param {Uint8Array[]} parts       consecutive IDAT payloads (one zlib stream)
 * @param {number} expectedLength    exact inflated size: H · (1 + 3W)
 * @param {(chunk: Uint8Array) => void} onChunk  may throw to abort early
 * @param {{ signal?: AbortSignal, onProgress?: (done: number) => void }} [opts]
 */
export async function inflateBounded(parts, expectedLength, onChunk, { signal, onProgress } = {}) {
  if (!hasNativeInflate()) throw fail('E_BROWSER', 'DecompressionStream unavailable');
  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  let writeError = null;
  const writing = (async () => {
    try {
      for (const part of parts) {
        if (part.length) await writer.write(part); // the stream copies the bytes; views stay intact
      }
      await writer.close();
    } catch (err) {
      writeError = err;
    }
  })();

  let total = 0;
  try {
    for (;;) {
      if (signal && signal.aborted) throw fail('E_CANCELLED');
      let step;
      try {
        step = await reader.read();
      } catch {
        throw fail('E_PNG_FORMAT', 'corrupt or truncated zlib stream');
      }
      if (step.done) break;
      const chunk = step.value;
      total += chunk.length;
      if (total > expectedLength) throw fail('E_PNG_FORMAT', 'image data larger than IHDR allows');
      onChunk(chunk);
      if (onProgress) onProgress(total);
    }
  } catch (err) {
    // Read errors were already mapped to E_PNG_FORMAT above; anything else came from
    // onChunk (header rejected, early stop, cancellation) and is passed through unchanged.
    try {
      await reader.cancel();
    } catch {
      /* already errored */
    }
    await writing.catch(() => {});
    throw err;
  }
  await writing;
  if (writeError) throw fail('E_PNG_FORMAT', 'corrupt or truncated zlib stream');
  if (total !== expectedLength) throw fail('E_PNG_FORMAT', 'image data size mismatch');
  return total;
}
