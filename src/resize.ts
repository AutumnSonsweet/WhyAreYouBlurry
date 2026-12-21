// Resampling with a Lanczos-3 kernel, stretched when shrinking so that it also low-passes: the
// same scheme as Pillow's Image.resize(LANCZOS). Separable, one pass per direction.
// Also area averaging (AreaResize), for the input of the subject models.

import { createImage, type RgbaImage } from './image.ts';

const LOBES = 3;

const lanczos = (x: number): number => {
  if (x === 0) return 1;
  if (x <= -LOBES || x >= LOBES) return 0;
  const px = Math.PI * x;
  return (LOBES * Math.sin(px) * Math.sin(px / LOBES)) / (px * px);
};

/** For each output sample: the first input sample it reads and its normalised weights. */
function kernels(from: number, to: number) {
  const scale = from / to;
  const support = LOBES * Math.max(1, scale);
  const taps = Math.ceil(support) * 2 + 1;
  const first = new Int32Array(to);
  const counts = new Int32Array(to);
  const weights = new Float32Array(to * taps);
  for (let i = 0; i < to; i++) {
    const centre = (i + 0.5) * scale;
    const start = Math.max(0, Math.floor(centre - support));
    const end = Math.min(from, Math.ceil(centre + support));
    let sum = 0;
    for (let j = start; j < end; j++) {
      const w = lanczos((j + 0.5 - centre) / Math.max(1, scale));
      weights[i * taps + (j - start)] = w;
      sum += w;
    }
    for (let j = 0; j < end - start; j++) weights[i * taps + j] /= sum;
    first[i] = start;
    counts[i] = end - start;
  }
  return { first, counts, weights, taps };
}

/** The image resampled to width x height. Alpha is set to opaque. */
export function resize(image: RgbaImage, width: number, height: number): RgbaImage {
  if (!(width >= 1 && height >= 1)) throw new RangeError(`cannot resize to ${width}x${height}`);
  if (width === image.width && height === image.height) {
    return { width, height, data: new Uint8ClampedArray(image.data) };
  }
  const src = image.data;
  // Rows first: image.height rows of `width` RGB samples, rounded to 8 bits as Pillow does, which
  // keeps the intermediate at a quarter of the memory floats would take.
  const kx = kernels(image.width, width);
  const rows = new Uint8ClampedArray(width * image.height * 3);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      const w0 = x * kx.taps;
      let p = (y * image.width + kx.first[x]) * 4;
      for (let j = 0; j < kx.counts[x]; j++, p += 4) {
        const w = kx.weights[w0 + j];
        r += w * src[p];
        g += w * src[p + 1];
        b += w * src[p + 2];
      }
      const o = (y * width + x) * 3;
      rows[o] = r;
      rows[o + 1] = g;
      rows[o + 2] = b;
    }
  }
  const ky = kernels(image.height, height);
  const out = createImage(width, height);
  const dst = out.data;
  for (let y = 0; y < height; y++) {
    const w0 = y * ky.taps;
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let p = (ky.first[y] * width + x) * 3;
      for (let j = 0; j < ky.counts[y]; j++, p += width * 3) {
        const w = ky.weights[w0 + j];
        r += w * rows[p];
        g += w * rows[p + 1];
        b += w * rows[p + 2];
      }
      const o = (y * width + x) * 4;
      // The clamped array rounds and clips; the kernel's negative lobes can overshoot.
      dst[o] = r;
      dst[o + 1] = g;
      dst[o + 2] = b;
      dst[o + 3] = 255;
    }
  }
  return out;
}

/**
 * Area averaging along one axis, from `from` pixels to `to`, counted in 1/to of an input pixel so
 * that every share is a whole number: output pixel i spans [i·from, (i+1)·from), input pixel j
 * [j·to, (j+1)·to). Per output pixel: the first input pixel under it, how many there are, and how
 * much of each it covers; those shares add up to `from`.
 */
function shares(from: number, to: number) {
  const taps = Math.ceil(from / to) + 1;
  const first = new Int32Array(to);
  const counts = new Int32Array(to);
  const amounts = new Float64Array(to * taps);
  for (let i = 0; i < to; i++) {
    const start = i * from;
    const end = start + from;
    const j0 = Math.floor(start / to);
    const j1 = Math.ceil(end / to);
    first[i] = j0;
    counts[i] = j1 - j0;
    for (let j = j0; j < j1; j++)
      amounts[i * taps + j - j0] = Math.min(end, (j + 1) * to) - Math.max(start, j * to);
  }
  return { first, counts, amounts, taps };
}

/**
 * Resampling by area averaging, as OpenCV's INTER_AREA and Pillow's BOX filter shrink: each output
 * pixel is the mean of the input under it, each input pixel weighed by how much of it is covered.
 * The input comes a band of rows at a time, top to bottom, so a large picture need not be read
 * whole. The sums are whole numbers until the one division at the end, so every browser gives the
 * same bytes, which a canvas does not.
 */
export class AreaResize {
  readonly width: number;
  readonly height: number;
  private readonly fromWidth: number;
  private readonly fromHeight: number;
  private readonly across: ReturnType<typeof shares>;
  /** Per output pixel and channel: the sum of share across × share down × value. */
  private readonly sums: Float64Array;
  /** The input row being added, resampled across. */
  private readonly row: Float64Array;
  /** Input rows added so far. */
  private y = 0;

  constructor(fromWidth: number, fromHeight: number, width: number, height: number) {
    if (!(fromWidth >= 1 && fromHeight >= 1 && width >= 1 && height >= 1))
      throw new RangeError(`cannot resize ${fromWidth}x${fromHeight} to ${width}x${height}`);
    this.width = width;
    this.height = height;
    this.fromWidth = fromWidth;
    this.fromHeight = fromHeight;
    this.across = shares(fromWidth, width);
    this.sums = new Float64Array(width * height * 3);
    this.row = new Float64Array(width * 3);
  }

  /** The next whole rows of the input, RGBA; alpha is not read. */
  add(rows: Uint8ClampedArray | Uint8Array): void {
    const count = rows.length / (this.fromWidth * 4);
    if (!Number.isInteger(count) || this.y + count > this.fromHeight)
      throw new RangeError('AreaResize: rows do not fit the input');
    const { first, counts, amounts, taps } = this.across;
    const { row, sums, width } = this;
    const from = this.fromHeight;
    const to = this.height;
    for (let r = 0; r < count; r++, this.y++) {
      const start = r * this.fromWidth * 4;
      for (let x = 0; x < width; x++) {
        let red = 0;
        let green = 0;
        let blue = 0;
        let p = start + first[x] * 4;
        for (let j = 0; j < counts[x]; j++, p += 4) {
          const a = amounts[x * taps + j];
          red += a * rows[p];
          green += a * rows[p + 1];
          blue += a * rows[p + 2];
        }
        row[x * 3] = red;
        row[x * 3 + 1] = green;
        row[x * 3 + 2] = blue;
      }
      // The output rows this input row lies under, and how much of it each covers.
      const top = this.y * to;
      const bottom = top + to;
      for (let o = Math.floor(top / from); o * from < bottom; o++) {
        const a = Math.min(bottom, (o + 1) * from) - Math.max(top, o * from);
        const at = o * width * 3;
        for (let k = 0; k < width * 3; k++) sums[at + k] += a * row[k];
      }
    }
  }

  /** The output, opaque: once every row of the input is in. */
  finish(): RgbaImage {
    if (this.y !== this.fromHeight) throw new RangeError('AreaResize: rows missing');
    const out = createImage(this.width, this.height);
    const area = this.fromWidth * this.fromHeight;
    const { sums } = this;
    const dst = out.data;
    for (let i = 0, o = 0; i < sums.length; i += 3, o += 4) {
      // The clamped array rounds to the nearest.
      dst[o] = sums[i] / area;
      dst[o + 1] = sums[i + 1] / area;
      dst[o + 2] = sums[i + 2] / area;
      dst[o + 3] = 255;
    }
    return out;
  }
}
