// Which pixels a region has, in one place for the two that need to know: the renderer, which makes
// the pixels (render.ts), and the outlines on the canvas (app/labels.ts), which must not show less
// covered than is.

import type { Rect } from '../image.ts';
import type { Part, Region } from './document.ts';
import type { Scale, Shape } from './shape.ts';

/**
 * Coverage (0..255) from which a pixel counts for a focus or background region; a focus region
 * that has it takes the pixel from a background region. A background region's own coverage
 * decides, not what a focus region over it leaves to it (behindFocus()): a focus stroke takes its
 * shape out of the background first (app/roles.ts), and counted twice, the soft edge between the
 * two would count for neither.
 */
export const OWNED = 128;

/**
 * The shape a part paints into a region. A cover hides whatever it touches at all, so it takes a
 * brush without the soft edge: what it hides, and what an eraser takes from it, is what the brush
 * outline swept.
 */
export function shapeIn(region: Region, part: Part): Shape {
  const { shape } = part;
  if (region.treatment.kind !== 'cover' || shape.type !== 'brush' || shape.softness === 0)
    return shape;
  return { ...shape, softness: 0 };
}

/**
 * A region's coverage of a pixel, `old`, after a part with coverage `value` there. Added parts add
 * up, to at most full: a stroke first takes its shape out of its own region too (app/roles.ts),
 * and the two together are the "normal" blending of paint programs, so that a stroke leaves full
 * what it crosses of its own kind, and two strokes side by side leave no unmarked seam.
 */
export const combine = (old: number, value: number, mode: Part['mode']): number =>
  mode === 'add' ? Math.min(255, old + value) : Math.round((old * (255 - value)) / 255);

/** Coverage left to a background region where a focus region covers `focus` of the pixel. */
export const behindFocus = (coverage: number, focus: number): number =>
  Math.round((coverage * (255 - focus)) / 255);

/**
 * Pixels a cover grows by on an output at `scale`, so that it hides everything the resampling
 * spread around. A cover hides every pixel with any coverage at all within that reach.
 */
export function coverReach(scale: Scale): number {
  // Lanczos-3 resampling spreads a source pixel over three output pixels to each side, more when
  // enlarging; one more for a shape's edge falling inside a pixel.
  const resampled = scale.x !== 1 || scale.y !== 1;
  return resampled ? Math.ceil(3 * Math.max(1, scale.x, scale.y)) + 1 : 0;
}

/**
 * Per pixel of `part`: 1 where a cover hides it, 0 elsewhere. `coverage` is the cover's, over
 * `rect`; `reach` is how far it grows, in the same pixels.
 */
export function hidden(coverage: Uint8Array, rect: Rect, part: Rect, reach: number): Uint8Array {
  const stride = rect.x1 - rect.x0;
  const w = part.x1 - part.x0;
  const h = part.y1 - part.y0;
  const out = new Uint8Array(w * h);
  // Rows of the coverage that the part can see, each spread sideways first.
  const y0 = Math.max(rect.y0, part.y0 - reach);
  const y1 = Math.min(rect.y1, part.y1 + reach);
  if (y0 >= y1) return out;
  const rows = new Uint8Array(w * (y1 - y0));
  const prefix = new Int32Array(stride + 1);
  for (let y = y0; y < y1; y++) {
    const from = (y - rect.y0) * stride;
    for (let x = 0; x < stride; x++) prefix[x + 1] = prefix[x] + (coverage[from + x] ? 1 : 0);
    for (let x = part.x0; x < part.x1; x++) {
      const a = Math.max(0, x - reach - rect.x0);
      const b = Math.min(stride, x + reach + 1 - rect.x0);
      if (b > a && prefix[b] > prefix[a]) rows[(y - y0) * w + x - part.x0] = 1;
    }
  }
  const counts = new Int32Array(w);
  const add = (y: number, sign: number) => {
    if (y < y0 || y >= y1) return;
    for (let x = 0; x < w; x++) counts[x] += sign * rows[(y - y0) * w + x];
  };
  for (let y = part.y0 - reach; y <= part.y0 + reach; y++) add(y, 1);
  for (let y = part.y0; y < part.y1; y++) {
    for (let x = 0; x < w; x++) if (counts[x] > 0) out[(y - part.y0) * w + x] = 1;
    add(y - reach, -1);
    add(y + reach + 1, 1);
  }
  return out;
}
