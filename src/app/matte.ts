// What a subject-selection model gives back, made into the mask of a focus region. The model
// answers with coverage, 0..255, for the picture stretched to its input size. soften() takes away
// the faint haze small models leave around the subject and makes its edge a smooth step. tidy()
// then fills holes the model left inside the subject (a patch of a neck it took for background)
// and drops specks far from it (a bit of a busy background it took for the subject), so that
// "其余设为背景" does not blur a hole in the middle of a person.
//
// tidy() follows scikit-image's remove_small_holes and remove_small_objects (skimage/morphology/
// misc.py: label the connected components, remove those of `max_size` pixels or fewer; a hole is
// a component of the inverted mask) on the mask cut where a pixel counts for the region, with
// conditions added:
// - A hole must be enclosed, as in scipy.ndimage.binary_fill_holes: background that reaches the
//   edge of the picture is not a hole.
// - A speck must be far from every large part: near one it may be a hand, a strand of hair, a
//   ball held up.
// - Each must look like what it is to become. Size alone cannot tell the neck the model missed
//   from the background seen between an arm and the body or between the spokes of a wheel (holes
//   of the same size), nor a stray bit of background from the tip of a wing. So, as Bayesian
//   matting and GrabCut begin, colour histograms of what the model is sure is subject and sure is
//   background decide: a hole is filled when its colours are clearly more often the subject's, a
//   speck dropped when they are clearly more often the background's.
// - A hole must also lie inside the subject, not in a net of it: nearly all of a band around it
//   must count. Dirt seen between spokes, or the cells of a printed grid, can have the subject's
//   colours, but the band around them crosses the neighbouring gaps.
// Parts are 8-connected and holes 4-connected, so that a hole is never let out through a diagonal
// gap between two subject pixels. Sizes are shares of the picture and distances shares of its
// side, so the result does not depend on the model's input size. The numbers below were measured
// on six test pictures with one clear subject, Eraser and RMBG-1.4 on WebGPU and WebAssembly,
// against BEN2's mattes.

import type { RgbaImage } from '../image.ts';

/** A pixel counts for the region from this coverage up, as in labels.ts and edit/render.ts. */
export const OWNED = 128;

/**
 * Holes of at most this share of the picture are looked at; a larger one is taken as meant. The
 * largest patch a model missed on the test pictures was 0.5% (the neck of flow 1: 0.15%).
 */
export const HOLE_MAX_SHARE = 0.01;

/**
 * How far from even the colours must lean: a hole is filled when, on average over its pixels,
 * its colours are the subject's rather than the background's (both equally likely before
 * looking) with odds of at least 0.5 + this; a speck is dropped at 0.5 - this or less. Of the
 * holes the band test lets through on the test pictures, the true gaps came out at 0.03 to 0.56,
 * the patches the models missed at 0.58 to 0.99 (the neck of flow 1: 0.60).
 */
export const COLOUR_MARGIN = 0.07;

/** Width of the band looked at around a hole, as a share of the square root of the mask's area. */
export const HOLE_RIM_WIDTH = 0.02;

/**
 * A hole is filled only when at least this share of the band around it counts. On the test
 * pictures the patches the models missed with the subject's colours came out at 0.98 to 1.00
 * (the neck of flow 1: 1.00), dirt seen between spokes at 0.81, the cells of a printed grid
 * mostly at 0.71 to 0.96.
 */
export const HOLE_RIM_SHARE = 0.97;

/** Bits per channel of the colour histograms: 4096 bins. */
const COLOUR_BITS = 4;

/**
 * Parts of at most this share of the picture are specks, if they are also far from the large
 * parts. Below the smallest subject the page accepts (MIN_COVERAGE in ui/subject.ts, 0.5%), so a
 * picture of one small subject keeps it.
 */
export const SPECK_MAX_SHARE = 0.002;

/**
 * A speck farther than this from every large part, as a share of the square root of the
 * picture's area, may be dropped; nearer, it may belong to the subject and is kept.
 */
export const SPECK_MIN_GAP = 0.05;

/**
 * Mask pixels of the soft edge a filled hole or a dropped speck takes with it: the smooth step
 * soften() leaves is two to three mask pixels wide.
 */
export const EDGE_STEPS = 3;

/**
 * A soft threshold on the matte: faint haze (below a quarter) goes, the subject (above three
 * quarters) is fully in, with a smooth step between, so a region does not pick up the halo that
 * small models leave around the subject.
 */
export function soften(mask: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) {
    const t = Math.min(1, Math.max(0, (mask[i] / 255 - 0.25) / 0.5));
    out[i] = Math.round(255 * t * t * (3 - 2 * t));
  }
  return out;
}

/** Picture pixels per mask pixel, along each axis: the model sees the picture stretched. */
export interface Spacing {
  readonly x: number;
  readonly y: number;
}

/**
 * The mask with holes filled and specks dropped (see above). `mask` is coverage after soften(),
 * row-major, of `picture`'s size: the picture as the model saw it. Neither is changed.
 */
export function tidy(
  mask: Uint8Array,
  picture: RgbaImage,
  spacing: Spacing = { x: 1, y: 1 },
): Uint8Array<ArrayBuffer> {
  const { width, height } = picture;
  const pixels = width * height;
  if (mask.length !== pixels || picture.data.length < pixels * 4)
    throw new RangeError('tidy: the mask and the picture differ in size');
  const out = mask.slice();
  if (pixels === 0) return out;
  const grid = { width, height };

  let odds: Float32Array | null = null;
  /** Mean colour odds of each chosen component of `label`. */
  const meanOdds = (label: Int32Array, sizes: number[], chosen: boolean[]) => {
    odds ??= subjectOdds(mask, picture);
    const sum = new Float64Array(sizes.length);
    for (let i = 0; i < pixels; i++) {
      const k = label[i] - 1;
      if (k >= 0 && chosen[k]) sum[k] += odds[i];
    }
    return sizes.map((size, k) => sum[k] / size);
  };

  // Holes: 4-connected parts of what does not count, enclosed, small, like the subject, and
  // inside it.
  const holes = components(grid, (i) => out[i] < OWNED, false);
  const maxHole = HOLE_MAX_SHARE * pixels;
  const small = holes.sizes.map((size, k) => !holes.edge[k] && size <= maxHole);
  if (small.some(Boolean)) {
    const like = meanOdds(holes.label, holes.sizes, small);
    const band = Math.max(1, Math.round(HOLE_RIM_WIDTH * Math.sqrt(pixels)));
    const fill = small.map(
      (s, k) =>
        s &&
        like[k] >= 0.5 + COLOUR_MARGIN &&
        rimShare(grid, holes.label, k + 1, holes.boxes[k], band, (i) => out[i] >= OWNED) >=
          HOLE_RIM_SHARE,
    );
    if (fill.some(Boolean)) {
      const filled = select(holes.label, fill);
      spread(grid, filled, (i) => out[i] >= OWNED && out[i] < 255);
      for (let i = 0; i < pixels; i++) if (filled[i]) out[i] = 255;
    }
  }

  // Specks: 8-connected parts of what counts, small, far from every part that is not, and like
  // the background.
  const parts = components(grid, (i) => out[i] >= OWNED, true);
  const maxSpeck = SPECK_MAX_SHARE * pixels;
  const large = parts.sizes.map((size) => size > maxSpeck);
  if (!large.some(Boolean) || large.every(Boolean)) return out;
  const distance = distanceFrom(grid, select(parts.label, large), spacing);
  const nearest = new Float64Array(parts.sizes.length).fill(Infinity);
  for (let i = 0; i < pixels; i++) {
    const k = parts.label[i] - 1;
    if (k >= 0 && distance[i] < nearest[k]) nearest[k] = distance[i];
  }
  const gap = SPECK_MIN_GAP * Math.sqrt(pixels * spacing.x * spacing.y);
  const far = parts.sizes.map((_, k) => !large[k] && nearest[k] > gap);
  if (!far.some(Boolean)) return out;
  const like = meanOdds(parts.label, parts.sizes, far);
  const drop = far.map((f, k) => f && like[k] <= 0.5 - COLOUR_MARGIN);
  if (drop.some(Boolean)) {
    const dropped = select(parts.label, drop);
    spread(grid, dropped, (i) => out[i] > 0 && out[i] < OWNED);
    for (let i = 0; i < pixels; i++) if (dropped[i]) out[i] = 0;
  }
  return out;
}

/**
 * Per pixel, how likely its colour is the subject's rather than the background's, 0..1: colour
 * histograms of the pixels the mask has fully in and fully out, each with one count added to
 * every bin, compared as likelihoods.
 */
function subjectOdds(mask: Uint8Array, picture: RgbaImage): Float32Array {
  const shift = 8 - COLOUR_BITS;
  const bins = 1 << (3 * COLOUR_BITS);
  const { data } = picture;
  const bin = new Uint16Array(mask.length);
  const subject = new Float64Array(bins).fill(1);
  const background = new Float64Array(bins).fill(1);
  let subjectCount = bins;
  let backgroundCount = bins;
  for (let i = 0; i < mask.length; i++) {
    const b =
      ((data[i * 4] >> shift) << (2 * COLOUR_BITS)) |
      ((data[i * 4 + 1] >> shift) << COLOUR_BITS) |
      (data[i * 4 + 2] >> shift);
    bin[i] = b;
    if (mask[i] === 255) {
      subject[b]++;
      subjectCount++;
    } else if (mask[i] === 0) {
      background[b]++;
      backgroundCount++;
    }
  }
  const byBin = new Float32Array(bins);
  for (let b = 0; b < bins; b++) {
    const s = subject[b] / subjectCount;
    byBin[b] = s / (s + background[b] / backgroundCount);
  }
  const odds = new Float32Array(mask.length);
  for (let i = 0; i < mask.length; i++) odds[i] = byBin[bin[i]];
  return odds;
}

interface Grid {
  width: number;
  height: number;
}

/** Half-open pixel box [x0, x1) x [y0, y1). */
interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Connected components of the pixels for which `inside` holds; 8- or 4-connected. */
function components({ width, height }: Grid, inside: (i: number) => boolean, eight: boolean) {
  const pixels = width * height;
  /** Per pixel: 0 outside, else 1 + the component's index. */
  const label = new Int32Array(pixels);
  const stack = new Int32Array(pixels);
  const sizes: number[] = [];
  /** Whether the component touches the edge of the grid. */
  const edge: boolean[] = [];
  const boxes: Box[] = [];
  for (let seed = 0; seed < pixels; seed++) {
    if (label[seed] !== 0 || !inside(seed)) continue;
    const id = sizes.length + 1;
    let size = 0;
    let touches = false;
    const box = { x0: width, y0: height, x1: 0, y1: 0 };
    let top = 0;
    stack[top++] = seed;
    label[seed] = id;
    while (top > 0) {
      const i = stack[--top];
      size++;
      const x = i % width;
      const y = (i - x) / width;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) touches = true;
      if (x < box.x0) box.x0 = x;
      if (x >= box.x1) box.x1 = x + 1;
      if (y < box.y0) box.y0 = y;
      if (y >= box.y1) box.y1 = y + 1;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if ((dx === 0 && dy === 0) || nx < 0 || nx >= width) continue;
          if (!eight && dx !== 0 && dy !== 0) continue;
          const j = ny * width + nx;
          if (label[j] === 0 && inside(j)) {
            label[j] = id;
            stack[top++] = j;
          }
        }
      }
    }
    sizes.push(size);
    edge.push(touches);
    boxes.push(box);
  }
  return { label, sizes, edge, boxes };
}

/**
 * The share of the pixels within `band` steps (8-connected) of component `id`, and not in it, for
 * which `counts` holds. The band is grown along rows, then along columns, over the component's
 * box widened by `band`.
 */
function rimShare(
  { width, height }: Grid,
  label: Int32Array,
  id: number,
  box: Box,
  band: number,
  counts: (i: number) => boolean,
): number {
  const x0 = Math.max(0, box.x0 - band);
  const y0 = Math.max(0, box.y0 - band);
  const w = Math.min(width, box.x1 + band) - x0;
  const h = Math.min(height, box.y1 + band) - y0;
  /** prefix[k]: how many of the first k cells of the current row or column are marked. */
  const prefix = new Int32Array(Math.max(w, h) + 1);
  const near = new Uint8Array(w * h);
  for (let y = box.y0; y < box.y1; y++) {
    const row = y * width + x0;
    for (let x = 0; x < w; x++) prefix[x + 1] = prefix[x] + (label[row + x] === id ? 1 : 0);
    const r = (y - y0) * w;
    for (let x = 0; x < w; x++)
      near[r + x] = prefix[Math.min(w, x + band + 1)] > prefix[Math.max(0, x - band)] ? 1 : 0;
  }
  let inBand = 0;
  let counted = 0;
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) prefix[y + 1] = prefix[y] + near[y * w + x];
    for (let y = 0; y < h; y++) {
      if (prefix[Math.min(h, y + band + 1)] === prefix[Math.max(0, y - band)]) continue;
      const i = (y0 + y) * width + x0 + x;
      if (label[i] === id) continue;
      inBand++;
      if (counts(i)) counted++;
    }
  }
  return inBand === 0 ? 0 : counted / inBand;
}

/** 1 where the pixel's component is chosen, else 0. */
function select(label: Int32Array, chosen: boolean[]): Uint8Array {
  const out = new Uint8Array(label.length);
  for (let i = 0; i < label.length; i++) if (label[i] > 0 && chosen[label[i] - 1]) out[i] = 1;
  return out;
}

/** Grows `set` (in place) by up to EDGE_STEPS 8-connected steps over pixels where `into` holds. */
function spread({ width, height }: Grid, set: Uint8Array, into: (i: number) => boolean): void {
  let front: number[] = [];
  for (let i = 0; i < set.length; i++) if (set[i]) front.push(i);
  for (let step = 0; step < EDGE_STEPS && front.length > 0; step++) {
    const next: number[] = [];
    for (const i of front) {
      const x = i % width;
      const y = (i - x) / width;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const j = ny * width + nx;
          if (!set[j] && into(j)) {
            set[j] = 1;
            next.push(j);
          }
        }
      }
    }
    front = next;
  }
}

/**
 * Distance of every pixel to the nearest pixel of `set`, in picture pixels: a two-pass chamfer
 * transform with the steps of the mask's spacing (within 8% of the straight-line distance).
 */
function distanceFrom({ width, height }: Grid, set: Uint8Array, spacing: Spacing): Float32Array {
  const d = new Float32Array(width * height);
  for (let i = 0; i < d.length; i++) d[i] = set[i] ? 0 : Infinity;
  const sx = spacing.x;
  const sy = spacing.y;
  const sd = Math.hypot(sx, sy);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      let v = d[i];
      if (x > 0) v = Math.min(v, d[i - 1] + sx);
      if (y > 0) {
        v = Math.min(v, d[i - width] + sy);
        if (x > 0) v = Math.min(v, d[i - width - 1] + sd);
        if (x < width - 1) v = Math.min(v, d[i - width + 1] + sd);
      }
      d[i] = v;
    }
  }
  for (let y = height - 1; y >= 0; y--) {
    for (let x = width - 1; x >= 0; x--) {
      const i = y * width + x;
      let v = d[i];
      if (x < width - 1) v = Math.min(v, d[i + 1] + sx);
      if (y < height - 1) {
        v = Math.min(v, d[i + width] + sy);
        if (x < width - 1) v = Math.min(v, d[i + width + 1] + sd);
        if (x > 0) v = Math.min(v, d[i + width - 1] + sd);
      }
      d[i] = v;
    }
  }
  return d;
}
