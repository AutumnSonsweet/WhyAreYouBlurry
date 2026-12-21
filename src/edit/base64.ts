// Bytes as text, for the one binary thing a document holds: a mask. Standard alphabet, padded.

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VALUE = new Int8Array(128).fill(-1);
for (let i = 0; i < 64; i++) VALUE[ALPHABET.charCodeAt(i)] = i;

export function toBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  // In pieces: one string concatenation per byte triple is slow on megabytes.
  for (let start = 0; start < bytes.length; start += 3 * 8192) {
    const end = Math.min(bytes.length, start + 3 * 8192);
    let text = '';
    for (let i = start; i < end; i += 3) {
      const a = bytes[i];
      const b = i + 1 < end ? bytes[i + 1] : 0;
      const c = i + 2 < end ? bytes[i + 2] : 0;
      text += ALPHABET[a >> 2] + ALPHABET[((a & 3) << 4) | (b >> 4)];
      text += i + 1 < end ? ALPHABET[((b & 15) << 2) | (c >> 6)] : '=';
      text += i + 2 < end ? ALPHABET[c & 63] : '=';
    }
    chunks.push(text);
  }
  return chunks.join('');
}

/** The bytes `text` stands for, or null if it is not padded base64. */
export function fromBase64(text: string): Uint8Array | null {
  const length = text.length;
  if (length % 4 !== 0) return null;
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const bytes = new Uint8Array((length / 4) * 3 - padding);
  let at = 0;
  for (let i = 0; i < length; i += 4) {
    const final = i + 4 === length ? padding : 0;
    let word = 0;
    for (let k = 0; k < 4; k++) {
      const code = text.charCodeAt(i + k);
      const value = k >= 4 - final ? (code === 61 ? 0 : -1) : code < 128 ? VALUE[code] : -1;
      if (value < 0) return null;
      word = (word << 6) | value;
    }
    bytes[at++] = word >> 16;
    if (final < 2) bytes[at++] = (word >> 8) & 255;
    if (final < 1) bytes[at++] = word & 255;
  }
  return bytes;
}
