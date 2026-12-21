// Huffman table construction for baseline JPEG (ITU-T T.81 Annex C and K.2).

import type { HuffmanSpec } from './tables.ts';

export interface HuffmanCodes {
  /** Canonical code per symbol. */
  readonly code: Uint16Array;
  /** Code length per symbol; 0 = the table has no code for it. */
  readonly len: Uint8Array;
}

export function buildCodes(spec: HuffmanSpec): HuffmanCodes {
  const code = new Uint16Array(256);
  const len = new Uint8Array(256);
  let next = 0;
  let v = 0;
  for (let l = 1; l <= 16; l++) {
    for (let i = 0; i < spec.bits[l - 1]; i++) {
      const symbol = spec.vals[v++];
      code[symbol] = next++;
      len[symbol] = l;
    }
    next <<= 1;
  }
  return { code, len };
}

// Longest code a Huffman tree over 257 symbols with 32-bit counts can produce is below this.
const MAX_TREE_DEPTH = 48;

/**
 * Optimal table with codes of at most 16 bits for the given symbol counts: Annex K.2, the
 * procedure libjpeg uses for -optimize. At least one count must be non-zero.
 */
export function buildOptimalSpec(counts: ArrayLike<number>): HuffmanSpec {
  const freq = new Float64Array(257);
  for (let i = 0; i < 256; i++) freq[i] = counts[i];
  freq[256] = 1; // reserved symbol: takes the all-ones code, which JPEG forbids
  const codeSize = new Int32Array(257);
  const others = new Int32Array(257).fill(-1);

  for (;;) {
    // The two least frequent entries; among equals the one with the larger index.
    let c1 = -1;
    let c2 = -1;
    let least = Infinity;
    for (let i = 0; i <= 256; i++) {
      if (freq[i] > 0 && freq[i] <= least) {
        least = freq[i];
        c1 = i;
      }
    }
    least = Infinity;
    for (let i = 0; i <= 256; i++) {
      if (freq[i] > 0 && freq[i] <= least && i !== c1) {
        least = freq[i];
        c2 = i;
      }
    }
    if (c2 < 0) break;
    freq[c1] += freq[c2];
    freq[c2] = 0;
    codeSize[c1]++;
    while (others[c1] >= 0) {
      c1 = others[c1];
      codeSize[c1]++;
    }
    others[c1] = c2;
    codeSize[c2]++;
    while (others[c2] >= 0) {
      c2 = others[c2];
      codeSize[c2]++;
    }
  }

  const count = new Int32Array(MAX_TREE_DEPTH + 1);
  for (let i = 0; i <= 256; i++) if (codeSize[i] > 0) count[codeSize[i]]++;
  // Fold lengths above 16 back into the legal range.
  for (let i = MAX_TREE_DEPTH; i > 16; i--) {
    while (count[i] > 0) {
      let j = i - 2;
      while (count[j] === 0) j--;
      count[i] -= 2;
      count[i - 1]++;
      count[j + 1] += 2;
      count[j]--;
    }
  }
  // Take the reserved symbol out of the longest length in use.
  let longest = 16;
  while (count[longest] === 0) longest--;
  count[longest]--;

  const vals: number[] = [];
  for (let l = 1; l <= MAX_TREE_DEPTH; l++) {
    for (let i = 0; i < 256; i++) if (codeSize[i] === l) vals.push(i);
  }
  return { bits: Array.from(count.subarray(1, 17)), vals };
}

/**
 * Bits per symbol for rate estimation. Symbols the table has no code for cost `missing` bits, so
 * the optimiser can still price them.
 */
export function costTable(spec: HuffmanSpec, missing: number): Float32Array {
  const { len } = buildCodes(spec);
  const cost = new Float32Array(256);
  for (let i = 0; i < 256; i++) cost[i] = len[i] || missing;
  return cost;
}
