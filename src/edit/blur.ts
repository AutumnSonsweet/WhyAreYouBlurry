// Gaussian blur of a part of an image, by three box filters in each direction: the cost does not
// grow with the blur radius.
//
// Everything is whole numbers (samples carry 6 fractional bits between passes, and a window's sum
// is exact), so a pixel's result depends on the pixels around it and on nothing else: blurring a
// rectangle alone gives the same bytes as blurring a larger one that contains it.

import type { Rect, RgbaImage } from '../image.ts';

const FRACTION_BITS = 6;

/** Widths of three box filters that together approximate a Gaussian of `sigma` (all odd). */
function boxWidths(sigma: number): number[] {
  const ideal = Math.sqrt(4 * sigma * sigma + 1);
  let lower = Math.floor(ideal);
  if (lower % 2 === 0) lower--;
  const lowerCount = Math.round(
    (12 * sigma * sigma - 3 * lower * lower - 12 * lower - 9) / (-4 * lower - 4),
  );
  return [0, 1, 2].map((i) => (i < lowerCount ? lower : lower + 2));
}

/** Pixels around a pixel that a blur of `sigma` reads, in each direction. */
export const blurReach = (sigma: number): number =>
  boxWidths(sigma).reduce((sum, w) => sum + (w - 1) / 2, 0);

/** Box filter along the rows of a width x height plane. Samples nearer than the radius to the
 *  left or right end are not valid afterwards. */
function boxRows(
  src: Uint16Array,
  dst: Uint16Array,
  width: number,
  height: number,
  box: number,
): void {
  const radius = (box - 1) / 2;
  const inverse = 1 / box;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = 0;
    for (let x = 0; x < box && x < width; x++) sum += src[row + x];
    for (let x = radius; x < width - radius; x++) {
      dst[row + x] = sum * inverse + 0.5;
      if (x + radius + 1 < width) sum += src[row + x + radius + 1] - src[row + x - radius];
    }
  }
}

/** Box filter along the columns; rows nearer than the radius to the top or bottom are not valid
 *  afterwards. */
function boxColumns(
  src: Uint16Array,
  dst: Uint16Array,
  width: number,
  height: number,
  box: number,
): void {
  const radius = (box - 1) / 2;
  const inverse = 1 / box;
  const sums = new Int32Array(width);
  for (let y = 0; y < box && y < height; y++) {
    for (let x = 0; x < width; x++) sums[x] += src[y * width + x];
  }
  for (let y = radius; y < height - radius; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) dst[row + x] = sums[x] * inverse + 0.5;
    if (y + radius + 1 >= height) break;
    const enter = (y + radius + 1) * width;
    const leave = (y - radius) * width;
    for (let x = 0; x < width; x++) sums[x] += src[enter + x] - src[leave + x];
  }
}

/**
 * The pixels of `rect` after blurring `image` with a Gaussian of `sigma`: RGB bytes, row-major.
 * Pixels outside `rect` take part as neighbours; beyond the image, its edge is repeated.
 */
export function blurRegion(image: RgbaImage, rect: Rect, sigma: number): Uint8ClampedArray {
  const widths = boxWidths(sigma);
  const margin = blurReach(sigma);
  const width = rect.x1 - rect.x0;
  const height = rect.y1 - rect.y0;
  const pw = width + 2 * margin;
  const ph = height + 2 * margin;
  const out = new Uint8ClampedArray(width * height * 3);
  const a = new Uint16Array(pw * ph);
  const b = new Uint16Array(pw * ph);
  // Source columns of the padded rows, clamped to the image once.
  const columns = new Int32Array(pw);
  for (let x = 0; x < pw; x++) {
    columns[x] = Math.max(0, Math.min(image.width - 1, rect.x0 - margin + x)) * 4;
  }
  const src = image.data;
  for (let c = 0; c < 3; c++) {
    for (let y = 0; y < ph; y++) {
      const from = Math.max(0, Math.min(image.height - 1, rect.y0 - margin + y)) * image.width * 4;
      const to = y * pw;
      for (let x = 0; x < pw; x++) a[to + x] = src[from + columns[x] + c] << FRACTION_BITS;
    }
    for (const box of widths) {
      if (box === 1) continue;
      boxRows(a, b, pw, ph, box);
      boxColumns(b, a, pw, ph, box);
    }
    for (let y = 0; y < height; y++) {
      const from = (y + margin) * pw + margin;
      const to = y * width * 3 + c;
      for (let x = 0; x < width; x++) {
        out[to + x * 3] = (a[from + x] + (1 << (FRACTION_BITS - 1))) >> FRACTION_BITS;
      }
    }
  }
  return out;
}
