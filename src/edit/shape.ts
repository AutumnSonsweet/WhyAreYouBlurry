// The shapes a region is made of, and their coverage: how much of each pixel a shape takes,
// 0..255. Coordinates are source-image pixels; `scale` takes them to the pixels being painted.
// The coverage of a pixel depends on the shape and the pixel alone, never on the rectangle asked
// for: a region painted in pieces is the same as one painted at once.

import type { Rect } from '../image.ts';
import { fromBase64, toBase64 } from './base64.ts';

export type Shape =
  /** A brush stroke: x0, y0, x1, y1, ... along its centre line; one pair is a tap. */
  | {
      readonly type: 'brush';
      readonly points: readonly number[];
      /** Where the brush covers half: the outline the page shows around the pointer. */
      readonly radius: number;
      /** 0..1: how wide the soft edge is, as a share of the radius; it lies across the outline,
       *  half inside, half out. */
      readonly softness: number;
    }
  | {
      readonly type: 'rect' | 'ellipse';
      /** Bounding box. */
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    }
  /** A closed outline: x0, y0, x1, y1, ... Where it crosses itself, the even-odd rule decides. */
  | { readonly type: 'lasso'; readonly points: readonly number[] }
  /**
   * A greyscale mask from outside (a subject-selection model), of any size, laid over the whole
   * image: 0 = out, 255 = in. `data` is its width * height bytes, row-major, as base64.
   */
  | {
      readonly type: 'mask';
      readonly width: number;
      readonly height: number;
      readonly data: string;
    };

/** Factors from source pixels to the pixels being painted. */
export interface Scale {
  readonly x: number;
  readonly y: number;
}

const UNIT: Scale = { x: 1, y: 1 };

/** Most points a brush stroke or a lasso may have: a hand-drawn stroke sampled at 240 Hz reaches
 *  this after 40 seconds. */
export const MAX_SHAPE_POINTS = 10_000;
/** Most pixels a mask may have. */
export const MAX_MASK_PIXELS = 16e6;

const masks = new WeakMap<Shape, Uint8Array>();

/** A mask shape from its bytes (width * height of them, row-major). */
export function maskShape(width: number, height: number, data: Uint8Array): Shape {
  if (data.length !== width * height) throw new RangeError('mask: data does not match its size');
  const shape: Shape = { type: 'mask', width, height, data: toBase64(data) };
  masks.set(shape, data);
  return shape;
}

function maskBytes(shape: Shape & { type: 'mask' }): Uint8Array {
  let bytes = masks.get(shape);
  if (!bytes) {
    bytes = fromBase64(shape.data) ?? new Uint8Array(0);
    masks.set(shape, bytes);
  }
  return bytes;
}

/**
 * A brush in painted pixels: full coverage out to `inner`, half at `radius`, none from `outer`
 * on. As the normal brush tip of Photoshop: the outline is where the brush covers half, which is
 * where a pixel counts for a region (OWNED in claim.ts), so that a region takes all the outline
 * swept and the soft edge does not eat into it. The edge is at least a pixel wide, so that a hard
 * brush still has a smooth outline.
 */
function brushProfile(shape: Shape & { type: 'brush' }, scale: Scale) {
  const radius = Math.max(0.5, shape.radius * Math.sqrt(scale.x * scale.y));
  const fade = Math.max(1, radius * shape.softness);
  return { fade, inner: radius - fade / 2, outer: radius + fade / 2 };
}

/** Everything a shape can touch, in painted pixels: whole pixels, not clipped to the image. */
export function boundsOf(shape: Shape, scale: Scale = UNIT): Rect {
  switch (shape.type) {
    case 'rect':
    case 'ellipse':
      return {
        x0: Math.floor(shape.x * scale.x),
        y0: Math.floor(shape.y * scale.y),
        x1: Math.ceil((shape.x + shape.width) * scale.x),
        y1: Math.ceil((shape.y + shape.height) * scale.y),
      };
    case 'mask':
      return { x0: -Infinity, y0: -Infinity, x1: Infinity, y1: Infinity };
    case 'brush':
    case 'lasso': {
      const r = shape.type === 'brush' ? brushProfile(shape, scale).outer : 0;
      const bounds = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
      for (let i = 0; i < shape.points.length; i += 2) {
        const x = shape.points[i] * scale.x;
        const y = shape.points[i + 1] * scale.y;
        bounds.x0 = Math.min(bounds.x0, Math.floor(x - r));
        bounds.y0 = Math.min(bounds.y0, Math.floor(y - r));
        bounds.x1 = Math.max(bounds.x1, Math.ceil(x + r));
        bounds.y1 = Math.max(bounds.y1, Math.ceil(y + r));
      }
      return bounds;
    }
  }
}

/**
 * Coverage of the pixels of `rect` (whole pixels, inside the image), row-major, 0..255.
 * @param image size of the picture being painted, which a mask is stretched over
 */
export function coverage(
  shape: Shape,
  scale: Scale,
  rect: Rect,
  image: { width: number; height: number },
): Uint8Array {
  const out = new Uint8Array((rect.x1 - rect.x0) * (rect.y1 - rect.y0));
  switch (shape.type) {
    case 'brush':
      brushCoverage(shape, scale, rect, out);
      break;
    case 'rect':
    case 'ellipse':
      boxCoverage(shape, scale, rect, out);
      break;
    case 'lasso':
      lassoCoverage(shape.points, scale, rect, out);
      break;
    case 'mask':
      maskCoverage(maskBytes(shape), shape.width, shape.height, rect, image, out);
      break;
  }
  return out;
}

// ---- Brush ----

let spanLo = 0;
let spanHi = 0;

/**
 * Where the row at height `yc` meets the stadium of radius `r` around the segment from (ax, ay)
 * along (dx, dy): spanLo..spanHi, empty when spanLo > spanHi. A convex set meets a line in one
 * interval, so the hull of the two end discs' and the body's intervals is exact.
 */
function stadiumSpan(ax: number, ay: number, dx: number, dy: number, r: number, yc: number): void {
  let lo = Infinity;
  let hi = -Infinity;
  const ey = yc - ay;
  let h = r * r - ey * ey;
  if (h >= 0) {
    const w = Math.sqrt(h);
    lo = ax - w;
    hi = ax + w;
  }
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared > 0) {
    const fy = ey - dy;
    h = r * r - fy * fy;
    if (h >= 0) {
      const w = Math.sqrt(h);
      lo = Math.min(lo, ax + dx - w);
      hi = Math.max(hi, ax + dx + w);
    }
    // The body: within r of the line, and between the two ends along it.
    const reach = r * Math.sqrt(lengthSquared);
    let b0 = -Infinity;
    let b1 = Infinity;
    if (dy !== 0) {
      const p = (ey * dx - reach) / dy;
      const q = (ey * dx + reach) / dy;
      b0 = Math.min(p, q);
      b1 = Math.max(p, q);
    } else if (Math.abs(ey * dx) > reach) b1 = -Infinity;
    if (dx !== 0) {
      const p = (-ey * dy) / dx;
      const q = (lengthSquared - ey * dy) / dx;
      b0 = Math.max(b0, Math.min(p, q));
      b1 = Math.min(b1, Math.max(p, q));
    } else if (ey * dy < 0 || ey * dy > lengthSquared) b1 = -Infinity;
    if (b0 <= b1) {
      lo = Math.min(lo, ax + b0);
      hi = Math.max(hi, ax + b1);
    }
  }
  spanLo = lo;
  spanHi = hi;
}

/** 255 out to the inner edge of the brush's soft edge, half at its radius, 0 past the edge. */
function brushCoverage(
  shape: Shape & { type: 'brush' },
  scale: Scale,
  rect: Rect,
  out: Uint8Array,
): void {
  const width = rect.x1 - rect.x0;
  const { fade, inner, outer } = brushProfile(shape, scale);
  // Distances are compared squared; the root is taken on the soft edge only.
  const innerSquared = inner * inner;
  const outerSquared = outer * outer;
  const { points } = shape;
  const segments = Math.max(1, points.length / 2 - 1);
  for (let s = 0; s < segments; s++) {
    const ax = points[s * 2] * scale.x;
    const ay = points[s * 2 + 1] * scale.y;
    const last = Math.min(s + 1, points.length / 2 - 1);
    const dx = points[last * 2] * scale.x - ax;
    const dy = points[last * 2 + 1] * scale.y - ay;
    const lengthSquared = dx * dx + dy * dy;
    const y0 = Math.max(rect.y0, Math.floor(Math.min(ay, ay + dy) - outer));
    const y1 = Math.min(rect.y1, Math.ceil(Math.max(ay, ay + dy) + outer));
    for (let y = y0; y < y1; y++) {
      const py = y + 0.5 - ay;
      stadiumSpan(ax, ay, dx, dy, outer, y + 0.5);
      // Pixels whose centre is in the span, one more on each side against rounding.
      const x0 = Math.max(rect.x0, Math.floor(spanLo - 0.5));
      const x1 = Math.min(rect.x1, Math.floor(spanHi - 0.5) + 2);
      for (let x = x0; x < x1; x++) {
        const px = x + 0.5 - ax;
        let t = lengthSquared > 0 ? (px * dx + py * dy) / lengthSquared : 0;
        t = Math.max(0, Math.min(1, t));
        const ex = px - t * dx;
        const ey = py - t * dy;
        const squared = ex * ex + ey * ey;
        if (squared >= outerSquared) continue;
        let value = 255;
        if (squared > innerSquared) {
          const u = (outer - Math.sqrt(squared)) / fade;
          value = Math.round(255 * u * u * (3 - 2 * u));
        }
        const i = (y - rect.y0) * width + (x - rect.x0);
        if (value > out[i]) out[i] = value;
      }
    }
  }
}

// ---- Rectangle and ellipse ----

const overlap = (a0: number, a1: number, b0: number, b1: number): number =>
  Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

/** Share of pixel (x, y) inside the ellipse inscribed in the box, from 4x4 samples at its rim. */
function ellipseShare(box: Rect, x: number, y: number): number {
  const rx = (box.x1 - box.x0) / 2;
  const ry = (box.y1 - box.y0) / 2;
  const cx = box.x0 + rx;
  const cy = box.y0 + ry;
  const inside = (px: number, py: number) => ((px - cx) / rx) ** 2 + ((py - cy) / ry) ** 2 <= 1;
  const corners =
    Number(inside(x, y)) +
    Number(inside(x + 1, y)) +
    Number(inside(x, y + 1)) +
    Number(inside(x + 1, y + 1));
  // A pixel with all corners out can still be crossed by a thin ellipse; sample those too when
  // the ellipse is smaller than a few pixels.
  if (corners === 4) return 1;
  if (corners === 0 && rx > 2 && ry > 2) return 0;
  let hits = 0;
  for (let sy = 0; sy < 4; sy++) {
    for (let sx = 0; sx < 4; sx++) hits += Number(inside(x + (sx + 0.5) / 4, y + (sy + 0.5) / 4));
  }
  return hits / 16;
}

function boxCoverage(
  shape: Shape & { type: 'rect' | 'ellipse' },
  scale: Scale,
  rect: Rect,
  out: Uint8Array,
): void {
  const box = {
    x0: shape.x * scale.x,
    y0: shape.y * scale.y,
    x1: (shape.x + shape.width) * scale.x,
    y1: (shape.y + shape.height) * scale.y,
  };
  const width = rect.x1 - rect.x0;
  const round = shape.type === 'ellipse';
  for (let y = Math.max(rect.y0, Math.floor(box.y0)); y < Math.min(rect.y1, box.y1); y++) {
    const rowShare = overlap(box.y0, box.y1, y, y + 1);
    for (let x = Math.max(rect.x0, Math.floor(box.x0)); x < Math.min(rect.x1, box.x1); x++) {
      const share = round ? ellipseShare(box, x, y) : rowShare * overlap(box.x0, box.x1, x, x + 1);
      out[(y - rect.y0) * width + (x - rect.x0)] = Math.round(255 * share);
    }
  }
}

// ---- Lasso ----

/** Sample rows per pixel row. */
const LASSO_ROWS = 4;

/** Even-odd fill of the closed polygon, exact along x and sampled LASSO_ROWS times along y. */
function lassoCoverage(points: readonly number[], scale: Scale, rect: Rect, out: Uint8Array): void {
  const width = rect.x1 - rect.x0;
  const height = rect.y1 - rect.y0;
  const count = points.length / 2;
  // Crossings of every sample row with every edge that spans it.
  const crossings: number[][] = Array.from({ length: height * LASSO_ROWS }, () => []);
  const rowOf = (y: number) => (y - rect.y0) * LASSO_ROWS - 0.5; // sample k is at row (k + 0.5) / 4
  for (let i = 0; i < count; i++) {
    const j = (i + 1) % count;
    let ax = points[i * 2] * scale.x;
    let ay = points[i * 2 + 1] * scale.y;
    let bx = points[j * 2] * scale.x;
    let by = points[j * 2 + 1] * scale.y;
    if (ay === by) continue;
    if (ay > by) [ax, ay, bx, by] = [bx, by, ax, ay];
    // Sample rows with ay <= y < by: each edge owns its upper end, so a vertex counts once.
    const first = Math.max(0, Math.ceil(rowOf(ay)));
    const end = Math.min(crossings.length, Math.ceil(rowOf(by)));
    const slope = (bx - ax) / (by - ay);
    for (let k = first; k < end; k++) {
      const y = rect.y0 + (k + 0.5) / LASSO_ROWS;
      crossings[k].push(ax + (y - ay) * slope);
    }
  }
  const row = new Float32Array(width);
  for (let y = 0; y < height; y++) {
    row.fill(0);
    for (let k = y * LASSO_ROWS; k < (y + 1) * LASSO_ROWS; k++) {
      const xs = crossings[k].sort((a, b) => a - b);
      for (let i = 0; i + 1 < xs.length; i += 2) {
        const from = Math.max(rect.x0, xs[i]);
        const to = Math.min(rect.x1, xs[i + 1]);
        for (let x = Math.floor(from); x < to; x++) {
          row[x - rect.x0] += overlap(from, to, x, x + 1);
        }
      }
    }
    for (let x = 0; x < width; x++) {
      out[y * width + x] = Math.round((255 * Math.min(LASSO_ROWS, row[x])) / LASSO_ROWS);
    }
  }
}

// ---- Mask ----

/** For each of `count` output samples from `start`: the first input sample it reads, and weights. */
function triangleKernels(from: number, to: number, start: number, count: number) {
  const factor = from / to;
  const support = Math.max(1, factor);
  const taps = Math.ceil(support) * 2 + 1;
  const first = new Int32Array(count);
  const counts = new Int32Array(count);
  const weights = new Float32Array(count * taps);
  for (let i = 0; i < count; i++) {
    const centre = (start + i + 0.5) * factor;
    const begin = Math.max(0, Math.floor(centre - support));
    const end = Math.min(from, Math.ceil(centre + support));
    let sum = 0;
    for (let j = begin; j < end; j++) {
      const w = Math.max(0, 1 - Math.abs(j + 0.5 - centre) / support);
      weights[i * taps + (j - begin)] = w;
      sum += w;
    }
    // A sample point beyond the last input centre reads only that input.
    if (sum === 0) weights[i * taps + (end - 1 - begin)] = sum = 1;
    for (let j = 0; j < end - begin; j++) weights[i * taps + j] /= sum;
    first[i] = begin;
    counts[i] = end - begin;
  }
  return { first, counts, weights, taps };
}

/** The mask stretched over the image: linear interpolation, averaging when it is being shrunk. */
function maskCoverage(
  mask: Uint8Array,
  maskWidth: number,
  maskHeight: number,
  rect: Rect,
  image: { width: number; height: number },
  out: Uint8Array,
): void {
  if (mask.length !== maskWidth * maskHeight) return; // not a valid mask: covers nothing
  const width = rect.x1 - rect.x0;
  const height = rect.y1 - rect.y0;
  const kx = triangleKernels(maskWidth, image.width, rect.x0, width);
  const ky = triangleKernels(maskHeight, image.height, rect.y0, height);
  // Along x first, for the mask rows the rectangle reads.
  const rowFrom = ky.first[0];
  const rowTo = ky.first[height - 1] + ky.counts[height - 1];
  const rows = new Float32Array((rowTo - rowFrom) * width);
  for (let my = rowFrom; my < rowTo; my++) {
    const to = (my - rowFrom) * width;
    for (let x = 0; x < width; x++) {
      let sum = 0;
      const from = my * maskWidth + kx.first[x];
      for (let j = 0; j < kx.counts[x]; j++) sum += kx.weights[x * kx.taps + j] * mask[from + j];
      rows[to + x] = sum;
    }
  }
  for (let y = 0; y < height; y++) {
    const from = (ky.first[y] - rowFrom) * width;
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let j = 0; j < ky.counts[y]; j++) {
        sum += ky.weights[y * ky.taps + j] * rows[from + j * width + x];
      }
      out[y * width + x] = Math.round(sum);
    }
  }
}

// ---- Validation ----

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function parsePoints(points: unknown, least: number): number[] {
  if (
    !Array.isArray(points) ||
    points.length < least * 2 ||
    points.length % 2 ||
    !points.every(isNumber)
  ) {
    throw new TypeError(
      least > 1 ? 'shape: an outline needs three points' : 'shape: points must be x, y pairs',
    );
  }
  if (points.length > MAX_SHAPE_POINTS * 2) throw new TypeError('shape: too many points');
  return [...points];
}

/** A shape from parsed JSON, checked field by field. Throws TypeError on malformed input. */
export function parseShape(value: unknown): Shape {
  const s = value as { type?: unknown; [key: string]: unknown } | null;
  switch (s?.type) {
    case 'brush': {
      const points = parsePoints(s.points, 1);
      if (!isNumber(s.radius) || s.radius <= 0)
        throw new TypeError('shape: radius must be positive');
      if (!isNumber(s.softness) || s.softness < 0 || s.softness > 1)
        throw new TypeError('shape: softness must be within 0..1');
      return { type: 'brush', points, radius: s.radius, softness: s.softness };
    }
    case 'rect':
    case 'ellipse':
      if (!isNumber(s.x) || !isNumber(s.y)) throw new TypeError('shape: position must be numbers');
      if (!isNumber(s.width) || !isNumber(s.height) || s.width <= 0 || s.height <= 0)
        throw new TypeError('shape: size must be positive');
      return { type: s.type, x: s.x, y: s.y, width: s.width, height: s.height };
    case 'lasso':
      return { type: 'lasso', points: parsePoints(s.points, 3) };
    case 'mask': {
      const side = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1;
      if (!side(s.width) || !side(s.height) || s.width * s.height > MAX_MASK_PIXELS)
        throw new TypeError('shape: mask size is out of range');
      const bytes = typeof s.data === 'string' ? fromBase64(s.data) : null;
      if (bytes?.length !== s.width * s.height)
        throw new TypeError('shape: mask data does not match its size');
      const shape: Shape = {
        type: 'mask',
        width: s.width,
        height: s.height,
        data: s.data as string,
      };
      masks.set(shape, bytes);
      return shape;
    }
    default:
      throw new TypeError('shape: unknown type');
  }
}
