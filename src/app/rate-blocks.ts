// The rate map as the page shows it: bits per pixel of each 16 × 16 block of the output, the area
// one entry of a 4:2:0 JPEG covers, on a scale from dark to bright. Video stream analysers draw it
// this way: Elecard StreamEye has black for no bits and white for the most in the frame, VQ
// Analyzer brighter blocks for more bits per pixel.

import type { RateMap } from '../session.ts';

export const BLOCK = 16;

export interface RateBlocks {
  across: number;
  down: number;
  /** Row-major. */
  bitsPerPixel: Float32Array;
  /** Bits of each block. */
  bits: Float32Array;
  /** Bits per pixel at the bright end of the scale; blocks above it look the same. */
  top: number;
}

/** The numbers a scale may end at. */
const TOPS = [0.1, 0.2, 0.3, 0.5, 0.8, 1, 1.5, 2, 3, 4, 5, 6, 8, 10, 12, 16, 24];
/** Share of the blocks the scale must hold. */
const WITHIN = 0.98;

export function rateBlocks(map: RateMap, width: number, height: number): RateBlocks {
  const across = Math.ceil(width / BLOCK);
  const down = Math.ceil(height / BLOCK);
  const bits = new Float32Array(across * down);
  const pixels = new Float32Array(across * down);
  for (let cy = 0; cy < map.cellsY; cy++) {
    const rows = Math.min(8, height - cy * 8);
    for (let cx = 0; cx < map.cellsX; cx++) {
      const block = (cy >> 1) * across + (cx >> 1);
      const area = rows * Math.min(8, width - cx * 8);
      bits[block] += map.bitsPerPixel[cy * map.cellsX + cx] * area;
      pixels[block] += area;
    }
  }
  const bitsPerPixel = bits.map((b, i) => b / pixels[i]);
  const sorted = Float32Array.from(bitsPerPixel).sort();
  const high = sorted[Math.floor((sorted.length - 1) * WITHIN)];
  const top = TOPS.find((t) => t >= high) ?? Math.ceil(high);
  return { across, down, bitsPerPixel, bits, top };
}

/** Black, purple, red, orange, pale yellow: matplotlib's "inferno", each lighter than the last. */
const STOPS = [
  [0, 0, 4],
  [40, 11, 84],
  [101, 21, 110],
  [159, 42, 99],
  [212, 72, 66],
  [245, 125, 21],
  [250, 193, 39],
  [252, 255, 164],
] as const;

/** The colour at `t` of the scale, 0 dark to 1 bright. */
export function heat(t: number): [number, number, number] {
  const at = Math.min(1, Math.max(0, t)) * (STOPS.length - 1);
  const i = Math.min(STOPS.length - 2, Math.floor(at));
  const mix = (c: 0 | 1 | 2) =>
    Math.round(STOPS[i][c] + (STOPS[i + 1][c] - STOPS[i][c]) * (at - i));
  return [mix(0), mix(1), mix(2)];
}
