// Canonical file-name rules — the JavaScript twin of mac-encoder/imagevault/filenames.py.
import { DEFAULT_ZIP_NAME, MAX_NAME_BYTES } from './constants.js';

const BIDI_AND_SEPARATORS = new Set([
  0x061c, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
]);
const MAX_EXTENSION_BYTES = 16;
const encoder = new TextEncoder();

export function isForbiddenCodePoint(cp) {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x2f ||
    cp === 0x5c ||
    BIDI_AND_SEPARATORS.has(cp) ||
    (cp >= 0xd800 && cp <= 0xdfff)
  );
}

export function utf8Length(text) {
  return encoder.encode(text).length;
}

function stripSpaces(text) {
  return text.replace(/^ +/, '').replace(/ +$/, '');
}

export function isCanonicalFilename(name) {
  if (typeof name !== 'string' || name.length === 0) return false;
  for (const ch of name) {
    if (isForbiddenCodePoint(ch.codePointAt(0))) return false; // also rejects lone surrogates
  }
  const bytes = utf8Length(name);
  if (bytes < 1 || bytes > MAX_NAME_BYTES) return false;
  if (name.normalize('NFC') !== name) return false;
  if (name === '.' || name === '..') return false;
  if (stripSpaces(name) !== name) return false;
  return true;
}

function truncateUtf8(text, limit) {
  let out = '';
  let used = 0;
  for (const ch of text) {
    const size = utf8Length(ch);
    if (used + size > limit) break;
    out += ch;
    used += size;
  }
  return out;
}

function fitLength(name) {
  if (utf8Length(name) <= MAX_NAME_BYTES) return name;
  const dot = name.lastIndexOf('.');
  if (dot > 0) {
    const suffix = name.slice(dot);
    const suffixBytes = utf8Length(suffix);
    if (suffixBytes <= MAX_EXTENSION_BYTES) {
      return truncateUtf8(name.slice(0, dot), MAX_NAME_BYTES - suffixBytes) + suffix;
    }
  }
  return truncateUtf8(name, MAX_NAME_BYTES);
}

function replaceLoneSurrogates(text) {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    out += cp >= 0xd800 && cp <= 0xdfff ? '?' : ch;
  }
  return out;
}

/** Map any input to a canonical basename (never a path). Mirrors sanitize_filename(). */
export function sanitizeFilename(raw, fallback = DEFAULT_ZIP_NAME) {
  let text = replaceLoneSurrogates(String(raw)).normalize('NFC');
  const parts = text.split(/[/\\]/);
  text = parts[parts.length - 1];
  text = Array.from(text)
    .filter((ch) => !isForbiddenCodePoint(ch.codePointAt(0)))
    .join('');
  for (let round = 0; round < 3; round++) {
    text = stripSpaces(text);
    if (text === '' || text === '.' || text === '..') text = fallback;
    text = fitLength(text).normalize('NFC');
    if (isCanonicalFilename(text)) return text;
  }
  return fallback;
}
