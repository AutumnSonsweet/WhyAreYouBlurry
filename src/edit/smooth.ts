// Edge-preserving smoothing: texture goes, outlines stay. The guided filter of He, Sun and Tang
// ("Guided Image Filtering", 2010) with the picture's own luma as the guide: where the luma varies
// little within a window the pixel becomes the local mean, where it varies much (an edge) the
// pixel is kept.
//
//   a = variance / (variance + epsilon)          per window, from the luma
//   b = (1 - a) * mean                           per window and channel
//   out = mean(a) * pixel + mean(b)              means over the windows that contain the pixel
//
// Window sums are whole numbers and a, b are rounded to fixed point before they are averaged, so
// a pixel's result depends on the pixels around it and on nothing else (see blur.ts).

import type { Rect, RgbaImage } from '../image.ts';

/** Rows worked on at a time: bounds the memory, whatever the size of the rectangle. */
const STRIP_ROWS = 128;
const A_ONE = 4096;
const B_SCALE = 16;

/** Largest window radius: sums of squared luma over the window stay within 32 bits. */
export const MAX_SMOOTH_RADIUS = 64;

/**
 * Sums over the (2r + 1)^2 window around each sample of a pw x ph plane. Valid for samples at
 * least r from every edge of the plane.
 */
function boxSums(
  src: Int32Array,
  tmp: Int32Array,
  dst: Int32Array,
  pw: number,
  ph: number,
  r: number,
): void {
  const box = 2 * r + 1;
  for (let y = 0; y < ph; y++) {
    const row = y * pw;
    let sum = 0;
    for (let x = 0; x < box; x++) sum += src[row + x];
    for (let x = r; x < pw - r; x++) {
      tmp[row + x] = sum;
      if (x + r + 1 < pw) sum += src[row + x + r + 1] - src[row + x - r];
    }
  }
  const sums = new Int32Array(pw);
  for (let y = 0; y < box; y++) {
    for (let x = r; x < pw - r; x++) sums[x] += tmp[y * pw + x];
  }
  for (let y = r; y < ph - r; y++) {
    dst.set(sums.subarray(r, pw - r), y * pw + r);
    if (y + r + 1 >= ph) break;
    const enter = (y + r + 1) * pw;
    const leave = (y - r) * pw;
    for (let x = r; x < pw - r; x++) sums[x] += tmp[enter + x] - tmp[leave + x];
  }
}

/**
 * The pixels of `rect` after smoothing `image`: RGB bytes, row-major.
 * @param radius window radius in pixels, 1..MAX_SMOOTH_RADIUS
 * @param epsilon luma variance (in squared grey levels) below which a window counts as texture
 */
export function smoothRegion(
  image: RgbaImage,
  rect: Rect,
  radius: number,
  epsilon: number,
): Uint8ClampedArray {
  const r = Math.max(1, Math.min(MAX_SMOOTH_RADIUS, Math.round(radius)));
  const n = (2 * r + 1) ** 2;
  const floor = Math.max(epsilon, 1e-6); // a flat window has no variance to divide by
  const width = rect.x1 - rect.x0;
  const out = new Uint8ClampedArray(width * (rect.y1 - rect.y0) * 3);
  const pw = width + 4 * r;
  const maxRows = Math.min(STRIP_ROWS, rect.y1 - rect.y0) + 4 * r;
  // Planes: luma, luma squared, R, G, B; then a and the three b.
  const planes = Array.from({ length: 5 }, () => new Int32Array(pw * maxRows));
  const sums = Array.from({ length: 5 }, () => new Int32Array(pw * maxRows));
  const tmp = new Int32Array(pw * maxRows);
  const columns = new Int32Array(pw);
  for (let x = 0; x < pw; x++) {
    columns[x] = Math.max(0, Math.min(image.width - 1, rect.x0 - 2 * r + x)) * 4;
  }
  for (let y0 = rect.y0; y0 < rect.y1; y0 += STRIP_ROWS) {
    const rows = Math.min(STRIP_ROWS, rect.y1 - y0);
    const ph = rows + 4 * r;
    for (let y = 0; y < ph; y++) {
      const from = Math.max(0, Math.min(image.height - 1, y0 - 2 * r + y)) * image.width * 4;
      for (let x = 0; x < pw; x++) {
        const p = from + columns[x];
        const red = image.data[p];
        const green = image.data[p + 1];
        const blue = image.data[p + 2];
        const luma = (77 * red + 150 * green + 29 * blue + 128) >> 8;
        const i = y * pw + x;
        planes[0][i] = luma;
        planes[1][i] = luma * luma;
        planes[2][i] = red;
        planes[3][i] = green;
        planes[4][i] = blue;
      }
    }
    for (let k = 0; k < 5; k++) boxSums(planes[k], tmp, sums[k], pw, ph, r);
    for (let y = r; y < ph - r; y++) {
      for (let x = r; x < pw - r; x++) {
        const i = y * pw + x;
        const mean = sums[0][i] / n;
        const variance = sums[1][i] / n - mean * mean;
        const a = Math.round((A_ONE * variance) / (variance + floor));
        planes[0][i] = a;
        const rest = ((A_ONE - a) * B_SCALE) / (A_ONE * n);
        planes[1][i] = Math.round(rest * sums[2][i]);
        planes[2][i] = Math.round(rest * sums[3][i]);
        planes[3][i] = Math.round(rest * sums[4][i]);
      }
    }
    // The valid samples of a and b start r in; summing them again is valid from 2r in.
    for (let k = 0; k < 4; k++) boxSums(planes[k], tmp, sums[k], pw, ph, r);
    for (let y = 0; y < rows; y++) {
      const from = (y0 + y) * image.width * 4;
      const to = (y0 - rect.y0 + y) * width * 3;
      for (let x = 0; x < width; x++) {
        const i = (y + 2 * r) * pw + x + 2 * r;
        const p = from + columns[x + 2 * r];
        const a = sums[0][i] / (A_ONE * n);
        for (let c = 0; c < 3; c++) {
          out[to + x * 3 + c] = a * image.data[p + c] + sums[1 + c][i] / (B_SCALE * n);
        }
      }
    }
  }
  return out;
}
