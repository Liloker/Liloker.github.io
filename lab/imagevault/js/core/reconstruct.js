// Streaming PNG scanline reconstruction (all five filter types) + sequential LSB extraction.
// Only two scanlines are kept in memory; channel values come straight from the decoded
// sample bytes, never from a canvas (§7.2, AC-05).
import { HEADER_CHANNELS, HEADER_LENGTH } from './constants.js';
import { fail } from './errors.js';
import { parseHeader } from './protocol.js';

export class ScanlineReconstructor {
  /** @param {(row: Uint8Array, y: number) => void} onRow — row is reused; consume synchronously */
  constructor(width, height, onRow) {
    this.width = width;
    this.height = height;
    this.stride = width * 3;
    this.prev = new Uint8Array(this.stride);
    this.cur = new Uint8Array(this.stride);
    this.filled = -1; // -1 = waiting for the filter-type byte
    this.filter = 0;
    this.rows = 0;
    this.onRow = onRow;
  }

  push(chunk) {
    let i = 0;
    const n = chunk.length;
    while (i < n) {
      if (this.rows >= this.height) throw fail('E_PNG_FORMAT', 'image data larger than IHDR allows');
      if (this.filled < 0) {
        this.filter = chunk[i++];
        if (this.filter > 4) throw fail('E_PNG_FORMAT', 'invalid filter type');
        this.filled = 0;
        continue;
      }
      const take = Math.min(this.stride - this.filled, n - i);
      this.cur.set(chunk.subarray(i, i + take), this.filled);
      this.filled += take;
      i += take;
      if (this.filled === this.stride) {
        this.#unfilter();
        this.onRow(this.cur, this.rows);
        const t = this.prev;
        this.prev = this.cur;
        this.cur = t;
        this.rows += 1;
        this.filled = -1;
      }
    }
  }

  finish() {
    if (this.rows !== this.height || this.filled !== -1) throw fail('E_PNG_FORMAT', 'image data size mismatch');
  }

  #unfilter() {
    const cur = this.cur;
    const prev = this.prev;
    const len = this.stride;
    switch (this.filter) {
      case 0:
        return;
      case 1: // Sub
        for (let i = 3; i < len; i++) cur[i] = cur[i] + cur[i - 3];
        return;
      case 2: // Up
        for (let i = 0; i < len; i++) cur[i] = cur[i] + prev[i];
        return;
      case 3: // Average
        for (let i = 0; i < 3; i++) cur[i] = cur[i] + (prev[i] >> 1);
        for (let i = 3; i < len; i++) cur[i] = cur[i] + ((cur[i - 3] + prev[i]) >> 1);
        return;
      case 4: // Paeth
        for (let i = 0; i < 3; i++) cur[i] = cur[i] + prev[i];
        for (let i = 3; i < len; i++) {
          const a = cur[i - 3];
          const b = prev[i];
          const c = prev[i - 3];
          const pa = Math.abs(b - c);
          const pb = Math.abs(a - c);
          const pc = Math.abs(a + b - c - c);
          cur[i] = cur[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
        }
        return;
      default:
        throw fail('E_PNG_FORMAT', 'invalid filter type');
    }
  }
}

/** Consumes reconstructed rows in RGB row-major channel order (§4.3). */
export class ChannelExtractor {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.channel = 0;
    this.headerBytes = new Uint8Array(HEADER_LENGTH);
    this.header = null;
    this.payload = null;
    this.pos = 0;
    this.acc = 0;
    this.accBits = 0;
  }

  get done() {
    return this.payload !== null && this.pos === this.payload.length;
  }

  pushRow(row) {
    let i = 0;
    const n = row.length;
    if (this.header === null) {
      const take = Math.min(HEADER_CHANNELS - this.channel, n);
      const hb = this.headerBytes;
      for (let k = 0; k < take; k++) {
        const ch = this.channel + k;
        hb[ch >> 2] |= (row[k] & 3) << (6 - 2 * (ch & 3)); // 2 bits per channel, MSB first
      }
      this.channel += take;
      i = take;
      if (this.channel < HEADER_CHANNELS) return;
      // Throws E_NOT_STEGO / E_HEADER right here → decoding stops early for foreign PNGs.
      this.header = parseHeader(this.headerBytes, { width: this.width, height: this.height });
      this.payload = new Uint8Array(this.header.payloadLength);
    }
    if (this.pos === this.payload.length || i >= n) {
      this.channel += n - i;
      return;
    }
    const out = this.payload;
    const len = out.length;
    let pos = this.pos;
    let acc = this.acc;
    let accBits = this.accBits;
    const start = i;
    if (this.header.bitsPerChannel === 2) {
      while (i < n && pos < len) {
        if (accBits === 0 && i + 4 <= n) {
          out[pos++] = ((row[i] & 3) << 6) | ((row[i + 1] & 3) << 4) | ((row[i + 2] & 3) << 2) | (row[i + 3] & 3);
          i += 4;
          continue;
        }
        acc = (acc << 2) | (row[i++] & 3);
        accBits += 2;
        if (accBits === 8) {
          out[pos++] = acc;
          acc = 0;
          accBits = 0;
        }
      }
    } else {
      while (i < n && pos < len) {
        if (accBits === 0 && i + 8 <= n) {
          out[pos++] =
            ((row[i] & 1) << 7) |
            ((row[i + 1] & 1) << 6) |
            ((row[i + 2] & 1) << 5) |
            ((row[i + 3] & 1) << 4) |
            ((row[i + 4] & 1) << 3) |
            ((row[i + 5] & 1) << 2) |
            ((row[i + 6] & 1) << 1) |
            (row[i + 7] & 1);
          i += 8;
          continue;
        }
        acc = (acc << 1) | (row[i++] & 1);
        accBits += 1;
        if (accBits === 8) {
          out[pos++] = acc;
          acc = 0;
          accBits = 0;
        }
      }
    }
    this.pos = pos;
    this.acc = acc;
    this.accBits = accBits;
    this.channel += i - start + (n - i);
  }

  result() {
    if (this.header === null) throw fail('E_NOT_STEGO', 'image smaller than header');
    if (!this.done) throw fail('E_HEADER', 'payload exceeds image');
    return { header: this.header, payload: this.payload };
  }
}
