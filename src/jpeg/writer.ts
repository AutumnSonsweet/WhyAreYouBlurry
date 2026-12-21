// Baseline JFIF writer: quantisation tables, Huffman tables and a token stream in, file bytes out.

import { buildCodes } from './huffman.ts';
import type { HuffmanSpec } from './tables.ts';

/**
 * One entropy-coded symbol with the bits that follow it:
 * (table << 28) | (symbol << 16) | extra bits, table as in STD_HUFFMAN.
 */
export type Token = number;

export const token = (table: number, symbol: number, extra: number): Token =>
  ((table << 28) | (symbol << 16) | extra) >>> 0;

/** Number of extra bits after a symbol: the DC size, or the low nibble of an AC (run, size). */
export const extraLength = (table: number, symbol: number): number =>
  table < 2 ? symbol : symbol & 15;

/** File bytes other than entropy-coded data: every marker segment, SOI and EOI. */
export function overheadBytes(specs: readonly HuffmanSpec[]): number {
  let size = 2 + 18 + 2 * (2 + 2 + 65) + (2 + 2 + 6 + 9) + (2 + 2 + 1 + 6 + 3) + 2;
  for (const spec of specs) size += 2 + 2 + 1 + 16 + spec.vals.length;
  return size;
}

export interface JpegParts {
  width: number;
  height: number;
  /** Luma samples per chroma sample in each direction: 2 = 4:2:0, 1 = 4:4:4. */
  lumaSampling: 1 | 2;
  /** [luma, chroma], zigzag order. */
  tables: readonly Uint8Array[];
  /** [DC luma, DC chroma, AC luma, AC chroma]. */
  specs: readonly HuffmanSpec[];
  tokens: Uint32Array;
  tokenCount: number;
  /** Size of the entropy-coded data before byte stuffing, for the first allocation. */
  payloadBits: number;
}

export function writeJpeg(parts: JpegParts): Uint8Array {
  const { width, height, lumaSampling, tables, specs, tokens, tokenCount } = parts;
  const payloadBytes = Math.ceil(parts.payloadBits / 8);
  let out = new Uint8Array(overheadBytes(specs) + payloadBytes + (payloadBytes >> 3) + 64);
  let p = 0;
  const u8 = (v: number) => {
    out[p++] = v;
  };
  const u16 = (v: number) => {
    out[p++] = v >> 8;
    out[p++] = v & 255;
  };

  u16(0xffd8);
  // APP0: JFIF 1.01, aspect ratio 1:1, no thumbnail.
  u16(0xffe0);
  u16(16);
  for (const ch of [0x4a, 0x46, 0x49, 0x46, 0]) u8(ch);
  u16(0x0101);
  u8(0);
  u16(1);
  u16(1);
  u8(0);
  u8(0);
  for (let t = 0; t < 2; t++) {
    u16(0xffdb);
    u16(67);
    u8(t);
    for (let k = 0; k < 64; k++) u8(tables[t][k]);
  }
  // SOF0: 8-bit baseline, Y Cb Cr.
  u16(0xffc0);
  u16(17);
  u8(8);
  u16(height);
  u16(width);
  u8(3);
  u8(1);
  u8((lumaSampling << 4) | lumaSampling);
  u8(0);
  u8(2);
  u8(0x11);
  u8(1);
  u8(3);
  u8(0x11);
  u8(1);
  specs.forEach((spec, i) => {
    u16(0xffc4);
    u16(19 + spec.vals.length);
    u8(((i >> 1) << 4) | (i & 1)); // class (0 DC, 1 AC) << 4 | destination
    for (let l = 0; l < 16; l++) u8(spec.bits[l]);
    for (const v of spec.vals) u8(v);
  });
  // SOS: one interleaved scan.
  u16(0xffda);
  u16(12);
  u8(3);
  u8(1);
  u8(0x00);
  u8(2);
  u8(0x11);
  u8(3);
  u8(0x11);
  u8(0);
  u8(63);
  u8(0);

  const codes = specs.map(buildCodes);
  let acc = 0;
  let pending = 0; // bits in acc not yet written; below 8 between symbols
  const flush = () => {
    while (pending >= 8) {
      const byte = (acc >>> (pending - 8)) & 255;
      out[p++] = byte;
      if (byte === 255) out[p++] = 0;
      pending -= 8;
    }
  };
  for (let i = 0; i < tokenCount; i++) {
    if (p + 16 > out.length) {
      const bigger = new Uint8Array(out.length + (out.length >> 2) + 1024);
      bigger.set(out.subarray(0, p));
      out = bigger;
    }
    const t = tokens[i];
    const table = t >>> 28;
    const symbol = (t >>> 16) & 255;
    const { code, len } = codes[table];
    acc = (acc << len[symbol]) | code[symbol];
    pending += len[symbol];
    flush();
    const extra = extraLength(table, symbol);
    if (extra > 0) {
      acc = (acc << extra) | (t & 0xffff);
      pending += extra;
      flush();
    }
  }
  if (pending > 0) {
    // Pad the last byte with ones.
    const pad = 8 - pending;
    acc = (acc << pad) | ((1 << pad) - 1);
    pending = 8;
    flush();
  }
  if (p + 2 > out.length) {
    const bigger = new Uint8Array(p + 2);
    bigger.set(out.subarray(0, p));
    out = bigger;
  }
  out[p++] = 0xff;
  out[p++] = 0xd9;
  return out.slice(0, p);
}
