// CRC-32/ISO-HDLC (the PNG / zlib CRC), slicing-by-4 for speed on large IDAT chunks.
const T0 = new Uint32Array(256);
const T1 = new Uint32Array(256);
const T2 = new Uint32Array(256);
const T3 = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  T0[n] = c >>> 0;
}
for (let n = 0; n < 256; n++) {
  T1[n] = (T0[T0[n] & 0xff] ^ (T0[n] >>> 8)) >>> 0;
  T2[n] = (T0[T1[n] & 0xff] ^ (T1[n] >>> 8)) >>> 0;
  T3[n] = (T0[T2[n] & 0xff] ^ (T2[n] >>> 8)) >>> 0;
}

/** Continue a CRC over bytes[start, end). Pass the previous return value as `crc` (default: fresh). */
export function crc32Update(crc, bytes, start = 0, end = bytes.length) {
  let c = ~crc >>> 0;
  let i = start;
  const stop4 = end - ((end - start) & 3);
  for (; i < stop4; i += 4) {
    c ^= bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24);
    c = T3[c & 0xff] ^ T2[(c >>> 8) & 0xff] ^ T1[(c >>> 16) & 0xff] ^ T0[c >>> 24];
  }
  for (; i < end; i++) c = T0[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

export function crc32(bytes, start = 0, end = bytes.length) {
  return crc32Update(0, bytes, start, end);
}
