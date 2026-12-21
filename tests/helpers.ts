import type { BackgroundMethod, EditDoc, Part, Region } from '../src/edit/document.ts';
import type { Shape } from '../src/edit/shape.ts';
import { createImage, type RgbaImage } from '../src/image.ts';

/** Deterministic pseudo-random numbers in [0, 1) (mulberry32). */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A stand-in for a photograph: smooth colour gradients, soft waves, hard-edged rectangles, a band
 * of fine texture and rows of thin strokes like small print.
 */
export function syntheticPhoto(width: number, height: number, seed = 1): RgbaImage {
  const rand = random(seed);
  const image = createImage(width, height);
  const { data } = image;
  const waves = Array.from({ length: 6 }, () => ({
    fx: (rand() * 0.2 + 0.01) * (rand() < 0.5 ? 1 : -1),
    fy: rand() * 0.2 + 0.01,
    phase: rand() * 6.28,
    amplitude: rand() * 30,
    channel: Math.floor(rand() * 3),
  }));
  const base = [rand() * 255, rand() * 255, rand() * 255];
  const slope = [rand() - 0.5, rand() - 0.5, rand() - 0.5];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      const rgb = base.map((v, c) => v + (slope[c] * 200 * (x + y)) / (width + height));
      for (const w of waves)
        rgb[w.channel] += w.amplitude * Math.sin(w.fx * x + w.fy * y + w.phase);
      if (y > height * 0.7) {
        const grain = (rand() - 0.5) * 80;
        for (let c = 0; c < 3; c++) rgb[c] += grain;
      }
      data[p] = rgb[0];
      data[p + 1] = rgb[1];
      data[p + 2] = rgb[2];
      data[p + 3] = 255;
    }
  }
  for (let i = 0; i < 8; i++) {
    const x0 = Math.floor(rand() * width);
    const y0 = Math.floor(rand() * height * 0.7);
    const w = Math.floor(rand() * width * 0.3) + 1;
    const h = Math.floor(rand() * height * 0.2) + 1;
    const colour = [rand() * 255, rand() * 255, rand() * 255];
    for (let y = y0; y < Math.min(height, y0 + h); y++) {
      for (let x = x0; x < Math.min(width, x0 + w); x++) {
        // Every other rectangle carries one-pixel strokes.
        const ink = i % 2 === 1 && (x + ((y >> 3) & 1)) % 3 === 0 && y % 8 < 5 ? 0.2 : 1;
        const p = (y * width + x) * 4;
        for (let c = 0; c < 3; c++) data[p + c] = colour[c] * ink;
      }
    }
  }
  return image;
}

/** Black one-pixel lines and outlines on white, like a diagram or a scanned drawing. */
export function lineArt(width: number, height: number, seed = 1): RgbaImage {
  const rand = random(seed);
  const image = solid(width, height, [255, 255, 255]);
  const ink = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    image.data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
  };
  for (let i = 0; i < 12; i++) {
    const x0 = Math.floor(rand() * width);
    const y0 = Math.floor(rand() * height);
    const x1 = Math.floor(rand() * width);
    const y1 = Math.floor(rand() * height);
    if (i % 3 === 0) {
      for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++) {
        ink(x, y0);
        ink(x, y1);
      }
      for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++) {
        ink(x0, y);
        ink(x1, y);
      }
    } else {
      const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
      for (let s = 0; s <= steps; s++) {
        ink(Math.round(x0 + ((x1 - x0) * s) / steps), Math.round(y0 + ((y1 - y0) * s) / steps));
      }
    }
  }
  return image;
}

/** Only black and white, in short random runs: a fax or a dithered picture. */
export function twoTone(width: number, height: number, seed = 1): RgbaImage {
  const rand = random(seed);
  const image = solid(width, height, [255, 255, 255]);
  let black = false;
  for (let p = 0; p < width * height; p++) {
    if (rand() < 0.3) black = !black;
    if (black) image.data.fill(0, p * 4, p * 4 + 3);
  }
  return image;
}

export function solid(width: number, height: number, [r, g, b]: number[]): RgbaImage {
  const image = createImage(width, height);
  for (let p = 0; p < image.data.length; p += 4) {
    image.data[p] = r;
    image.data[p + 1] = g;
    image.data[p + 2] = b;
    image.data[p + 3] = 255;
  }
  return image;
}

/** Pearson correlation of two equally long series; NaN when one is constant. */
export function correlation(a: readonly number[], b: readonly number[]): number {
  const n = a.length;
  let sa = 0;
  let sb = 0;
  for (let i = 0; i < n; i++) {
    sa += a[i];
    sb += b[i];
  }
  const ma = sa / n;
  const mb = sb / n;
  let ab = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < n; i++) {
    ab += (a[i] - ma) * (b[i] - mb);
    aa += (a[i] - ma) ** 2;
    bb += (b[i] - mb) ** 2;
  }
  return ab / Math.sqrt(aa * bb);
}

/** Largest difference between two images over R, G and B. */
export function maxDifference(a: RgbaImage, b: RgbaImage): number {
  let max = 0;
  for (let p = 0; p < a.data.length; p++) {
    if ((p & 3) === 3) continue;
    max = Math.max(max, Math.abs(a.data[p] - b.data[p]));
  }
  return max;
}

/**
 * A minimal 8x8 baseline JPEG with `components` components, each one flat block: all tables
 * share one quantisation table and one-code Huffman tables (DC category 0 and end of block are
 * both the code "0"). Four components make a CMYK file.
 */
export function flatJpeg(components: number): Uint8Array {
  const segment = (marker: number, payload: number[]) => [
    0xff,
    marker,
    (payload.length + 2) >> 8,
    (payload.length + 2) & 255,
    ...payload,
  ];
  const ids = Array.from({ length: components }, (_, i) => i + 1);
  const oneCode = [1, ...new Array(15).fill(0), 0];
  return Uint8Array.from([
    0xff,
    0xd8,
    ...segment(0xdb, [0, ...new Array(64).fill(1)]),
    ...segment(0xc0, [8, 0, 8, 0, 8, components, ...ids.flatMap((id) => [id, 0x11, 0])]),
    ...segment(0xc4, [0x00, ...oneCode, 0x10, ...oneCode]),
    ...segment(0xda, [components, ...ids.flatMap((id) => [id, 0]), 0, 63, 0]),
    ...new Array(Math.ceil(components / 4)).fill(0),
    0xff,
    0xd9,
  ]);
}

// ---- Documents ----

export const brush = (points: number[], radius = 12, softness = 0.5): Shape => ({
  type: 'brush',
  points,
  radius,
  softness,
});

export const box = (
  x: number,
  y: number,
  width: number,
  height: number,
  type: 'rect' | 'ellipse' = 'rect',
): Shape => ({ type, x, y, width, height });

const added = (shapes: Shape | Shape[]): Part[] =>
  [shapes].flat().map((shape) => ({ shape, mode: 'add' }));

export const focus = (id: string, shapes: Shape | Shape[], strength = 1): Region => ({
  id,
  treatment: { kind: 'focus', strength },
  parts: added(shapes),
});

export const background = (
  id: string,
  method: BackgroundMethod,
  shapes: Shape | Shape[],
  strength = 1,
): Region => ({ id, treatment: { kind: 'background', method, strength }, parts: added(shapes) });

/** A cover in one colour, or filled in from its surroundings when no colour is given. */
export const cover = (
  id: string,
  shapes: Shape | Shape[],
  color?: [number, number, number],
): Region => ({
  id,
  treatment: color ? { kind: 'cover', fill: 'solid', color } : { kind: 'cover', fill: 'inpaint' },
  parts: added(shapes),
});

export const docOf = (...regions: Region[]): EditDoc => ({ regions });
