/** Opaque or translucent 8-bit RGBA pixels, row-major. */
export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray | Uint8Array;
}

/** Half-open pixel rectangle [x0, x1) x [y0, y1). */
export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export const isEmpty = (rect: Rect): boolean => rect.x0 >= rect.x1 || rect.y0 >= rect.y1;

/** Smallest rectangle containing both; an empty one contributes nothing. */
export function union(a: Rect, b: Rect): Rect {
  if (isEmpty(a)) return { ...b };
  if (isEmpty(b)) return { ...a };
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}

/** Whether `outer` covers all of `inner`. */
export const contains = (outer: Rect, inner: Rect): boolean =>
  outer.x0 <= inner.x0 && outer.y0 <= inner.y0 && outer.x1 >= inner.x1 && outer.y1 >= inner.y1;

/** `rect` grown to whole pixels and cut to a width x height image. */
export function clipRect(rect: Rect, width: number, height: number): Rect {
  return {
    x0: Math.max(0, Math.floor(rect.x0)),
    y0: Math.max(0, Math.floor(rect.y0)),
    x1: Math.min(width, Math.ceil(rect.x1)),
    y1: Math.min(height, Math.ceil(rect.y1)),
  };
}

export const EMPTY_RECT: Readonly<Rect> = { x0: 0, y0: 0, x1: 0, y1: 0 };

export function createImage(width: number, height: number): RgbaImage {
  return { width, height, data: new Uint8ClampedArray(width * height * 4) };
}

/**
 * One 32-bit word per pixel of `image`, red in the lowest byte (as on every processor browsers run
 * on): the same memory where that is possible, else a copy.
 */
export function words(image: RgbaImage): Int32Array {
  const { data } = image;
  const count = image.width * image.height;
  if (data.byteOffset % 4 === 0) return new Int32Array(data.buffer, data.byteOffset, count);
  return new Int32Array(Uint8Array.from(data.subarray(0, count * 4)).buffer);
}

/**
 * Takes a pixel (a word as above; alpha does not count) into a checksum of several, from 0 on.
 * Pixels that differ in one place never have the same checksum; in more, one time in 2^32 or so.
 */
export const checksum = (sum: number, pixel: number): number =>
  Math.imul(sum ^ (pixel & 0xffffff), 0x01000193);

/**
 * Where two images of the same size differ: for each band of `rows` rows from the top, the span of
 * columns in which any pixel of the band differs in any channel. Bands with no difference give no
 * rectangle.
 */
export function differingRects(a: RgbaImage, b: RgbaImage, rows: number): Rect[] {
  const { width, height } = a;
  const rects: Rect[] = [];
  if (a.data === b.data) return rects;
  const p = words(a);
  const q = words(b);
  for (let y0 = 0; y0 < height; y0 += rows) {
    const y1 = Math.min(height, y0 + rows);
    let x0 = width;
    let x1 = 0;
    for (let y = y0; y < y1; y++) {
      const row = y * width;
      let left = 0;
      while (left < width && p[row + left] === q[row + left]) left++;
      if (left === width) continue;
      let right = width;
      while (p[row + right - 1] === q[row + right - 1]) right--;
      if (left < x0) x0 = left;
      if (right > x1) x1 = right;
    }
    if (x0 < x1) rects.push({ x0, y0, x1, y1 });
  }
  return rects;
}
