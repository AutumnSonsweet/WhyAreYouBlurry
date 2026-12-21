// Pixels from quantised levels: what a JPEG decoder shows for a file made of them. Previews use
// this instead of a round trip through a real decoder. Chroma is upsampled with the triangle
// filter libjpeg-turbo calls "fancy upsampling", so the result is within rounding of what
// browsers display.

import type { RgbaImage } from '../image.ts';
import { idct8x8 } from './dct.ts';

/** One colour component as a grid of 8x8 blocks. */
export interface BlockGrid {
  /** Blocks per row. */
  readonly bw: number;
  /** Block rows. */
  readonly bh: number;
}

export interface Plane {
  plane: Uint8Array;
  stride: number;
}

const samples = new Float32Array(64);
const dequantised = new Float32Array(64);

/** Dequantise and inverse-transform every block of one component into an 8-bit plane. */
export function decodePlane(grid: BlockGrid, levels: Int16Array, table: Uint8Array): Plane {
  const stride = grid.bw * 8;
  const plane = new Uint8Array(stride * grid.bh * 8);
  for (let by = 0; by < grid.bh; by++) {
    for (let bx = 0; bx < grid.bw; bx++) {
      const o = (by * grid.bw + bx) * 64;
      let last = 0;
      for (let k = 0; k < 64; k++) {
        const v = levels[o + k];
        dequantised[k] = v * table[k];
        if (v !== 0) last = k;
      }
      const base = by * 8 * stride + bx * 8;
      if (last === 0) {
        // DC only: a flat block.
        let v = Math.round(dequantised[0] / 8 + 128);
        v = v < 0 ? 0 : Math.min(v, 255);
        for (let y = 0; y < 8; y++) plane.fill(v, base + y * stride, base + y * stride + 8);
        continue;
      }
      idct8x8(dequantised, 0, samples);
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          const v = Math.round(samples[y * 8 + x] + 128);
          plane[base + y * stride + x] = v < 0 ? 0 : Math.min(v, 255);
        }
      }
    }
  }
  return { plane, stride };
}

/**
 * 2x upsampling in both directions of the cw x ch samples that belong to the image, the way
 * libjpeg-turbo does it: weights 9:3:3:1 ("fancy" h2v2 upsampling) with the image's own edge
 * samples repeated, and plain repetition for components no more than two samples wide.
 */
function upsample2x(src: Uint8Array, stride: number, cw: number, ch: number): Uint8Array {
  const outW = cw * 2;
  const out = new Uint8Array(outW * ch * 2);
  if (cw <= 2) {
    for (let oy = 0; oy < ch * 2; oy++) {
      for (let ox = 0; ox < outW; ox++) out[oy * outW + ox] = src[(oy >> 1) * stride + (ox >> 1)];
    }
    return out;
  }
  const sums = new Int32Array(cw);
  for (let oy = 0; oy < ch * 2; oy++) {
    const near = oy >> 1;
    const far = Math.min(ch - 1, Math.max(0, oy & 1 ? near + 1 : near - 1));
    for (let x = 0; x < cw; x++) sums[x] = 3 * src[near * stride + x] + src[far * stride + x];
    const row = oy * outW;
    for (let x = 0; x < cw; x++) {
      const left = sums[x > 0 ? x - 1 : x];
      const right = sums[x < cw - 1 ? x + 1 : x];
      out[row + 2 * x] = (3 * sums[x] + left + 8) >> 4;
      out[row + 2 * x + 1] = (3 * sums[x] + right + 7) >> 4;
    }
  }
  return out;
}

export interface Frame {
  readonly width: number;
  readonly height: number;
  readonly lumaSampling: 1 | 2;
  /** Y, Cb, Cr. */
  readonly grids: readonly BlockGrid[];
  /** Per component: 64 levels per block, zigzag order. */
  readonly levels: readonly Int16Array[];
  /** [luma, chroma], zigzag order. */
  readonly tables: readonly Uint8Array[];
}

export function reconstruct(frame: Frame): RgbaImage {
  const { width, height, grids, levels, tables } = frame;
  const data = new Uint8ClampedArray(width * height * 4);
  const y = decodePlane(grids[0], levels[0], tables[0]);
  let cb = decodePlane(grids[1], levels[1], tables[1]);
  let cr = decodePlane(grids[2], levels[2], tables[1]);
  if (frame.lumaSampling === 2) {
    const cw = Math.ceil(width / 2);
    const ch = Math.ceil(height / 2);
    cb = { plane: upsample2x(cb.plane, cb.stride, cw, ch), stride: cw * 2 };
    cr = { plane: upsample2x(cr.plane, cr.stride, cw, ch), stride: cw * 2 };
  }
  for (let py = 0; py < height; py++) {
    let p = py * width * 4;
    const yRow = py * y.stride;
    const cRow = py * cb.stride;
    for (let px = 0; px < width; px++, p += 4) {
      const lum = y.plane[yRow + px];
      const u = cb.plane[cRow + px] - 128;
      const v = cr.plane[cRow + px] - 128;
      data[p] = lum + 1.402 * v;
      data[p + 1] = lum - 0.344136 * u - 0.714136 * v;
      data[p + 2] = lum + 1.772 * u;
      data[p + 3] = 255;
    }
  }
  return { width, height, data };
}
