// Objective measures of how far an encoded image is from its source. All take plain arrays; masks
// are per pixel, non-zero = counted.

import type { RgbaImage } from './image.ts';

/** Luma (BT.601 full range, as JFIF uses), one float per pixel. */
export function toLuma(image: RgbaImage): Float32Array {
  const { data } = image;
  const y = new Float32Array(image.width * image.height);
  for (let i = 0, p = 0; i < y.length; i++, p += 4) {
    y[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }
  return y;
}

const toDecibels = (squaredErrorSum: number, samples: number): number => {
  if (samples === 0) return Number.NaN;
  return squaredErrorSum === 0
    ? Infinity
    : 10 * Math.log10((255 * 255 * samples) / squaredErrorSum);
};

/** PSNR in dB between two planes. Infinity for identical inputs, NaN for an empty mask. */
export function psnr(a: ArrayLike<number>, b: ArrayLike<number>, mask?: ArrayLike<number>): number {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < a.length; i++) {
    if (mask && !mask[i]) continue;
    const d = a[i] - b[i];
    sum += d * d;
    n++;
  }
  return toDecibels(sum, n);
}

/** PSNR over the R, G and B samples of two images of the same size. */
export function psnrRgb(a: RgbaImage, b: RgbaImage, mask?: ArrayLike<number>): number {
  let sum = 0;
  let n = 0;
  for (let i = 0, p = 0; p < a.data.length; i++, p += 4) {
    if (mask && !mask[i]) continue;
    for (let c = 0; c < 3; c++) {
      const d = a.data[p + c] - b.data[p + c];
      sum += d * d;
    }
    n += 3;
  }
  return toDecibels(sum, n);
}

const SSIM_WINDOW = (() => {
  const k = new Float32Array(11);
  let sum = 0;
  for (let i = 0; i < 11; i++) {
    k[i] = Math.exp(-((i - 5) ** 2) / (2 * 1.5 * 1.5));
    sum += k[i];
  }
  return k.map((v) => v / sum);
})();

function windowed(
  src: Float32Array,
  width: number,
  height: number,
  tmp: Float32Array,
  dst: Float32Array,
): void {
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let s = 0;
      for (let i = -5; i <= 5; i++) {
        const xx = x + i < 0 ? 0 : x + i >= width ? width - 1 : x + i;
        s += SSIM_WINDOW[i + 5] * src[row + xx];
      }
      tmp[row + x] = s;
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let s = 0;
      for (let i = -5; i <= 5; i++) {
        const yy = y + i < 0 ? 0 : y + i >= height ? height - 1 : y + i;
        s += SSIM_WINDOW[i + 5] * tmp[yy * width + x];
      }
      dst[y * width + x] = s;
    }
  }
}

/**
 * Mean SSIM between two luma planes (Wang et al. 2004: 11x11 Gaussian window, sigma 1.5,
 * K1 = 0.01, K2 = 0.03, L = 255; edges replicated), over the masked pixels.
 */
export function ssim(
  a: Float32Array,
  b: Float32Array,
  width: number,
  height: number,
  mask?: ArrayLike<number>,
): number {
  const n = width * height;
  const tmp = new Float32Array(n);
  const product = new Float32Array(n);
  const muA = new Float32Array(n);
  const muB = new Float32Array(n);
  const aa = new Float32Array(n);
  const bb = new Float32Array(n);
  const ab = new Float32Array(n);
  windowed(a, width, height, tmp, muA);
  windowed(b, width, height, tmp, muB);
  for (let i = 0; i < n; i++) product[i] = a[i] * a[i];
  windowed(product, width, height, tmp, aa);
  for (let i = 0; i < n; i++) product[i] = b[i] * b[i];
  windowed(product, width, height, tmp, bb);
  for (let i = 0; i < n; i++) product[i] = a[i] * b[i];
  windowed(product, width, height, tmp, ab);
  const c1 = (0.01 * 255) ** 2;
  const c2 = (0.03 * 255) ** 2;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (mask && !mask[i]) continue;
    const ma = muA[i];
    const mb = muB[i];
    const va = aa[i] - ma * ma;
    const vb = bb[i] - mb * mb;
    const cov = ab[i] - ma * mb;
    sum += ((2 * ma * mb + c1) * (2 * cov + c2)) / ((ma * ma + mb * mb + c1) * (va + vb + c2));
    count++;
  }
  return count ? sum / count : Number.NaN;
}

/** Grey levels added to both means of blockiness(): steps below this are rounding, not tiles. */
export const BLOCKINESS_FLOOR = 0.5;

/**
 * How much the 8x8 grid shows: the mean luma step between neighbouring pixels across a block
 * boundary, divided by the mean step between neighbours inside a block. About 1 for a photograph;
 * a tiled image scores well above. Both means get BLOCKINESS_FLOOR added, so a flat area whose
 * blocks differ by a rounding step does not count as tiled. `luma` has `stride` samples per row;
 * `mask`, if given, `width` per row, and only steps between two pixels it marks count.
 */
export function blockiness(
  luma: ArrayLike<number>,
  width: number,
  height: number,
  mask?: ArrayLike<number>,
  stride = width,
): number {
  let across = 0;
  let acrossCount = 0;
  let inside = 0;
  let insideCount = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (mask && !mask[i]) continue;
      const l = y * stride + x;
      if (x + 1 < width && (!mask || mask[i + 1])) {
        const d = Math.abs(luma[l + 1] - luma[l]);
        if ((x & 7) === 7) {
          across += d;
          acrossCount++;
        } else {
          inside += d;
          insideCount++;
        }
      }
      if (y + 1 < height && (!mask || mask[i + width])) {
        const d = Math.abs(luma[l + stride] - luma[l]);
        if ((y & 7) === 7) {
          across += d;
          acrossCount++;
        } else {
          inside += d;
          insideCount++;
        }
      }
    }
  }
  if (acrossCount === 0 || insideCount === 0) return Number.NaN;
  return (across / acrossCount + BLOCKINESS_FLOOR) / (inside / insideCount + BLOCKINESS_FLOOR);
}

// ---- Colour difference ----

const linear = (v: number): number => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const labCurve = (t: number): number =>
  t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 / 116) * t + 16 / 116;

/** sRGB (0..255, need not be integers) to CIE L*a*b*, D65 white. */
export function srgbToLab(r: number, g: number, b: number): [number, number, number] {
  const lr = linear(r);
  const lg = linear(g);
  const lb = linear(b);
  const x = labCurve((0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047);
  const y = labCurve(0.2126729 * lr + 0.7151522 * lg + 0.072175 * lb);
  const z = labCurve((0.0193339 * lr + 0.119192 * lg + 0.9503041 * lb) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

const DEG = Math.PI / 180;
const hueDegrees = (b: number, a: number): number => {
  if (a === 0 && b === 0) return 0;
  const h = Math.atan2(b, a) / DEG;
  return h < 0 ? h + 360 : h;
};

/** CIEDE2000 colour difference between two L*a*b* colours (Sharma, Wu, Dalal 2005). */
export function deltaE2000(
  [l1, a1, b1]: readonly [number, number, number],
  [l2, a2, b2]: readonly [number, number, number],
): number {
  const meanC7 = ((Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2) ** 7;
  const g = 0.5 * (1 - Math.sqrt(meanC7 / (meanC7 + 25 ** 7)));
  const a1p = (1 + g) * a1;
  const a2p = (1 + g) * a2;
  const c1p = Math.hypot(a1p, b1);
  const c2p = Math.hypot(a2p, b2);
  const h1p = hueDegrees(b1, a1p);
  const h2p = hueDegrees(b2, a2p);
  const dL = l2 - l1;
  const dC = c2p - c1p;
  let dh = 0;
  let meanH = h1p + h2p;
  if (c1p * c2p !== 0) {
    dh = h2p - h1p;
    if (dh > 180) dh -= 360;
    else if (dh < -180) dh += 360;
    if (Math.abs(h1p - h2p) <= 180) meanH /= 2;
    else meanH = meanH < 360 ? (meanH + 360) / 2 : (meanH - 360) / 2;
  }
  const dH = 2 * Math.sqrt(c1p * c2p) * Math.sin((dh / 2) * DEG);
  const meanL = (l1 + l2) / 2;
  const meanC = (c1p + c2p) / 2;
  const t =
    1 -
    0.17 * Math.cos((meanH - 30) * DEG) +
    0.24 * Math.cos(2 * meanH * DEG) +
    0.32 * Math.cos((3 * meanH + 6) * DEG) -
    0.2 * Math.cos((4 * meanH - 63) * DEG);
  const sL = 1 + (0.015 * (meanL - 50) ** 2) / Math.sqrt(20 + (meanL - 50) ** 2);
  const sC = 1 + 0.045 * meanC;
  const sH = 1 + 0.015 * meanC * t;
  const rotation =
    -2 *
    Math.sqrt(meanC ** 7 / (meanC ** 7 + 25 ** 7)) *
    Math.sin(60 * DEG * Math.exp(-(((meanH - 275) / 25) ** 2)));
  return Math.sqrt(
    (dL / sL) ** 2 + (dC / sC) ** 2 + (dH / sH) ** 2 + rotation * (dC / sC) * (dH / sH),
  );
}

export interface ColourShift {
  /** Mean CIEDE2000 over the tiles. */
  mean: number;
  /** 95th percentile: the worst patches. */
  p95: number;
}

/**
 * Colour shift of whole patches: both images are averaged over `tile` x `tile` pixel tiles, and
 * the CIEDE2000 difference is taken per tile. Averaging removes detail and noise, so what is left
 * is the kind of error seen as a tinted block. Tiles are counted when their centre pixel is in the
 * mask. About 1 is the smallest difference an eye notices side by side; above 5 is plainly another
 * colour.
 */
export function colourShift(
  source: RgbaImage,
  encoded: RgbaImage,
  mask?: ArrayLike<number>,
  tile = 8,
): ColourShift {
  const { width, height } = source;
  const values: number[] = [];
  const mean = (image: RgbaImage, x0: number, y0: number): [number, number, number] => {
    const x1 = Math.min(width, x0 + tile);
    const y1 = Math.min(height, y0 + tile);
    let r = 0;
    let g = 0;
    let b = 0;
    for (let y = y0; y < y1; y++) {
      for (let p = (y * width + x0) * 4; p < (y * width + x1) * 4; p += 4) {
        r += image.data[p];
        g += image.data[p + 1];
        b += image.data[p + 2];
      }
    }
    const n = (x1 - x0) * (y1 - y0);
    return srgbToLab(r / n, g / n, b / n);
  };
  for (let y0 = 0; y0 < height; y0 += tile) {
    for (let x0 = 0; x0 < width; x0 += tile) {
      const cx = Math.min(width - 1, x0 + (tile >> 1));
      const cy = Math.min(height - 1, y0 + (tile >> 1));
      if (mask && !mask[cy * width + cx]) continue;
      values.push(deltaE2000(mean(source, x0, y0), mean(encoded, x0, y0)));
    }
  }
  if (values.length === 0) return { mean: Number.NaN, p95: Number.NaN };
  values.sort((a, b) => a - b);
  return {
    mean: values.reduce((a, b) => a + b, 0) / values.length,
    p95: values[Math.min(values.length - 1, Math.floor(values.length * 0.95))],
  };
}
