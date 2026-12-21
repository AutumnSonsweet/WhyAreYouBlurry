// A document applied to an image at its output size: the pixels to encode, how much each 8x8 cell
// weighs when the bytes are shared out, and which region each pixel counts for. Updating to a new
// document only redoes what the difference touches, and ends in the same state as starting over.
//
// How a pixel comes about, which is also the order of precedence where regions overlap:
//   1. covers  The image with every cover filled in ("clean"). Nothing after this step reads the
//              image itself, so what a cover hides cannot come back through a blur next to it.
//   2. background  Each background region in turn replaces what is there by its method applied to
//              the clean image, as far as its coverage goes and no focus region is in the way.
//   3. focus   Focus regions change no pixel; they raise the weight of their cells and keep the
//              background methods out.

import {
  checksum,
  clipRect,
  EMPTY_RECT,
  isEmpty,
  type Rect,
  type RgbaImage,
  union,
  words,
} from '../image.ts';
import { behindFocus, combine, coverReach, hidden, OWNED, shapeIn } from './claim.ts';
import { type EditDoc, EMPTY_DOC, type Part, type Region } from './document.ts';
import { inpaint } from './inpaint.ts';
import { METHODS } from './methods.ts';
import { boundsOf, coverage, type Scale } from './shape.ts';

/** A cell next to a focus cell gets this share of its neighbour's emphasis. */
const FEATHER = 0.5;
/** Rows composed at a time, at least: bounds the working memory on a large change. */
const BAND_ROWS = 512;

export interface Update {
  /** Where pixels may have changed: whole cells, no two rectangles overlapping. */
  pixels: Rect[];
  /** Whether any cell's weight, or the region a pixel counts for, may have changed. */
  fields: boolean;
}

interface Layer {
  region: Region;
  /** What `owner` holds for this region's pixels; stays while the region does. */
  slot: number;
  /** Position in the document. */
  order: number;
  /** Bounding box of the added shapes, within the image. */
  rect: Rect;
  /** Coverage over `rect`, 0..255. */
  cover: Uint8Array;
}

const intersect = (a: Rect, b: Rect): Rect => ({
  x0: Math.max(a.x0, b.x0),
  y0: Math.max(a.y0, b.y0),
  x1: Math.min(a.x1, b.x1),
  y1: Math.min(a.y1, b.y1),
});

const touches = (a: Rect, b: Rect): boolean => !isEmpty(intersect(a, b));

const grow = (rect: Rect, by: number): Rect => ({
  x0: rect.x0 - by,
  y0: rect.y0 - by,
  x1: rect.x1 + by,
  y1: rect.y1 + by,
});

/** Rectangles covering the same pixels, none overlapping another: overlapping ones are merged. */
function disjoint(rects: Rect[]): Rect[] {
  const out: Rect[] = [];
  for (let rect of rects) {
    if (isEmpty(rect)) continue;
    for (let i = 0; i < out.length; ) {
      if (touches(out[i], rect)) {
        rect = union(rect, out[i]);
        out.splice(i, 1);
        i = 0;
      } else i++;
    }
    out.push(rect);
  }
  return out;
}

const samePart = (a: Part, b: Part): boolean => a.shape === b.shape && a.mode === b.mode;
const sameTreatment = (a: Region, b: Region): boolean =>
  JSON.stringify(a.treatment) === JSON.stringify(b.treatment);
const isCover = (layer: Layer): boolean => layer.region.treatment.kind === 'cover';

export class RegionRenderer {
  /** The image with the current document applied. Encoders read it; nothing else writes it. */
  readonly pixels: RgbaImage;
  readonly cellsX: number;
  readonly cellsY: number;
  /** Per pixel: the slot of the region it counts for, 0 for none. See regionAt(). */
  readonly owner: Uint16Array;

  private readonly base: RgbaImage;
  private readonly scale: Scale;
  private readonly width: number;
  private readonly height: number;
  /** Pixels a cover grows by (see claim.ts). */
  private readonly coverReach: number;
  /** The base image with the covers filled in; the base image itself while there are none. */
  private clean: RgbaImage;
  /** Per pixel: the slot of the cover over it, 0 for none. Allocated with the first cover. */
  private covered: Uint16Array | null = null;
  /** Per cell, 0..1: emphasis asked for by focus regions. */
  private readonly focus: Float32Array;
  /** Per cell, 0..1: how much lighter background regions make it. */
  private readonly lighter: Float32Array;
  private layers = new Map<string, Layer>();
  /** Slot -> layer; slot 0 is "no region". */
  private readonly slots: (Layer | null)[] = [null];
  private doc: EditDoc = EMPTY_DOC;

  /**
   * @param base the image at its output size; not modified
   * @param sourceWidth size of the image the document's coordinates refer to
   */
  constructor(base: RgbaImage, sourceWidth: number, sourceHeight: number) {
    this.base = base;
    this.clean = base;
    this.width = base.width;
    this.height = base.height;
    this.scale = { x: base.width / sourceWidth, y: base.height / sourceHeight };
    this.coverReach = coverReach(this.scale);
    this.pixels = {
      width: base.width,
      height: base.height,
      data: new Uint8ClampedArray(base.data),
    };
    this.cellsX = Math.ceil(base.width / 8);
    this.cellsY = Math.ceil(base.height / 8);
    this.owner = new Uint16Array(base.width * base.height);
    this.focus = new Float32Array(this.cellsX * this.cellsY);
    this.lighter = new Float32Array(this.cellsX * this.cellsY);
  }

  /** Bring pixels, weights and owners to `doc`. */
  update(doc: EditDoc): Update {
    if (doc === this.doc) return { pixels: [], fields: false };
    const changed: Rect[] = []; // to compose again
    const coverChanged: Rect[] = []; // where `clean` must be made again
    const mark = (layer: Layer, rect: Rect, wasCover = isCover(layer)) => {
      if (isEmpty(rect)) return;
      changed.push(this.snap(layer, rect));
      if (wasCover || isCover(layer)) coverChanged.push(grow(rect, this.coverReach));
    };

    const next = new Map<string, Layer>();
    let reordered = false;
    let lastOrder = -1;
    doc.regions.forEach((region, order) => {
      const old = this.layers.get(region.id);
      if (old) {
        if (old.order < lastOrder) reordered = true;
        lastOrder = old.order;
      }
      let layer = old;
      if (!old || !this.extend(old, region, mark)) {
        if (old) this.drop(old, mark);
        layer = this.build(region, mark);
      }
      (layer as Layer).order = order;
      next.set(region.id, layer as Layer);
    });
    for (const [id, old] of this.layers) if (!next.has(id)) this.drop(old, mark);
    this.layers = next;
    this.doc = doc;
    // Which of two regions is on top may have changed anywhere they are.
    if (reordered) for (const layer of next.values()) mark(layer, layer.rect);

    const ordered = [...next.values()];
    const whole = { x0: 0, y0: 0, x1: this.width, y1: this.height };
    for (const rect of this.fillCovers(
      ordered,
      disjoint(coverChanged.map((r) => intersect(r, whole))),
    )) {
      changed.push(rect);
    }
    const rects = disjoint(
      changed.map((r) => ({
        x0: Math.max(0, Math.floor(r.x0 / 8) * 8),
        y0: Math.max(0, Math.floor(r.y0 / 8) * 8),
        x1: Math.min(this.width, Math.ceil(r.x1 / 8) * 8),
        y1: Math.min(this.height, Math.ceil(r.y1 / 8) * 8),
      })),
    );
    const reach = ordered.reduce(
      (most, l) => Math.max(most, this.methodOf(l)?.pixels?.reach(1, this.base) ?? 0),
      0,
    );
    const bandRows = Math.ceil(Math.max(BAND_ROWS, 8 * reach) / 8) * 8;
    for (const rect of rects) {
      for (let y0 = rect.y0; y0 < rect.y1; y0 += bandRows) {
        this.compose({ ...rect, y0, y1: Math.min(rect.y1, y0 + bandRows) }, ordered);
      }
    }
    return { pixels: rects, fields: rects.length > 0 };
  }

  /**
   * Weight per cell for an encoder. A focus cell weighs `focusWeight` at full strength, a cell
   * made lighter by a background region 1 / `lighterWeight`, an untouched one 1; in between
   * geometrically. Focus is feathered one cell outwards so that quality does not change abruptly
   * at the edge of a region.
   */
  cellWeights(focusWeight: number, lighterWeight: number): Float32Array {
    const { cellsX, cellsY, focus, lighter } = this;
    const weights = new Float32Array(cellsX * cellsY);
    for (let cy = 0; cy < cellsY; cy++) {
      for (let cx = 0; cx < cellsX; cx++) {
        let around = 0;
        for (let y = Math.max(0, cy - 1); y <= Math.min(cellsY - 1, cy + 1); y++) {
          for (let x = Math.max(0, cx - 1); x <= Math.min(cellsX - 1, cx + 1); x++) {
            around = Math.max(around, focus[y * cellsX + x]);
          }
        }
        const c = cy * cellsX + cx;
        const emphasis = Math.max(focus[c], FEATHER * around);
        weights[c] = emphasis > 0 ? focusWeight ** emphasis : lighterWeight ** -lighter[c];
      }
    }
    return weights;
  }

  /** Emphasis per cell, 0..1, as the focus regions ask (not feathered). */
  get emphasis(): Float32Array {
    return this.focus;
  }

  /**
   * The image with the covers of the current document filled in and nothing else: what is left of
   * the image once the covers have hidden what they hide. Not to be modified.
   */
  coverFilled(): RgbaImage {
    return this.clean;
  }

  /** The image at its output size, before any document. Not to be modified. */
  get original(): RgbaImage {
    return this.base;
  }

  /**
   * For an encoder that reads the pixels in squares of `side`, repeating the last row and column:
   * asks `holds` about every square a cover reaches into, by its number (row-major) and the
   * checksum() of what is to be read there, with each cover's colour, or what a smooth fill put
   * there, in its place. Stops at the first no; returns whether there was none.
   */
  everyCoveredSquare(side: number, holds: (square: number, sum: number) => boolean): boolean {
    const { width, height, covered } = this;
    const covers = [...this.layers.values()].filter((l) => isCover(l) && !isEmpty(l.rect));
    if (covers.length === 0) return true;
    if (!covered) return false;
    const pixels = words(this.pixels);
    const clean = words(this.clean);
    /** The colour of a solid cover as such a word; null for a smooth fill. */
    const colourOf = (slot: number): number | null => {
      const treatment = this.slots[slot]?.region.treatment;
      if (treatment?.kind !== 'cover' || treatment.fill !== 'solid') return null;
      const [r, g, b] = new Uint8ClampedArray(treatment.color);
      return r | (g << 8) | (b << 16);
    };
    const colours = this.slots.map((_, slot) => colourOf(slot));
    // A square all of one colour always has the same checksum.
    const flat = colours.map((colour) => {
      let sum = 0;
      for (let i = 0; colour !== null && i < side * side; i++) sum = checksum(sum, colour);
      return sum;
    });
    const across = Math.ceil(width / side);
    for (const rect of disjoint(covers.map((l) => grow(l.rect, this.coverReach)))) {
      const area = clipRect(rect, width, height);
      for (let sy = Math.floor(area.y0 / side); sy * side < area.y1; sy++) {
        for (let sx = Math.floor(area.x0 / side); sx * side < area.x1; sx++) {
          const x0 = sx * side;
          const y0 = sy * side;
          const inside = x0 + side <= width && y0 + side <= height;
          const x1 = Math.min(width, x0 + side);
          const first = covered[y0 * width + x0];
          let same = true;
          let any = false;
          for (let y = y0; y < Math.min(height, y0 + side); y++) {
            for (let p = y * width + x0; p < y * width + x1; p++) {
              if (covered[p] !== first) same = false;
              if (covered[p] !== 0) any = true;
            }
            if (any && !same) break;
          }
          if (!any) continue;
          let sum = 0;
          if (same && inside && colours[first] !== null) sum = flat[first];
          else {
            for (let y = y0; y < y0 + side; y++) {
              const row = Math.min(y, height - 1) * width;
              for (let x = x0; x < x0 + side; x++) {
                const p = row + (x < width ? x : width - 1);
                const slot = covered[p];
                sum = checksum(sum, slot === 0 ? pixels[p] : (colours[slot] ?? clean[p]));
              }
            }
          }
          if (!holds(sy * across + sx, sum)) return false;
        }
      }
    }
    return true;
  }

  /** Whether the document changes nothing: the pixels are the image's, every weight is neutral. */
  isPristine(): boolean {
    if (this.focus.some((v) => v > 0) || this.lighter.some((v) => v > 0)) return false;
    const a = this.pixels.data;
    const b = this.base.data;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  /** The region behind a value of `owner`; undefined for 0. */
  regionAt(slot: number): Region | undefined {
    return this.slots[slot]?.region;
  }

  /** The slot `owner` holds for a region of the current document; 0 if it has no such region. */
  slotOf(id: string): number {
    return this.layers.get(id)?.slot ?? 0;
  }

  /** One more than the largest value `owner` can hold. */
  get slotCount(): number {
    return this.slots.length;
  }

  /**
   * Per slot: 1 when its pixels are one colour per square because the user asked for that (a
   * solid cover, a mosaic). An encoder cannot make those look more tiled than they are meant to.
   */
  flatSlots(): Uint8Array {
    const flat = new Uint8Array(this.slots.length);
    this.slots.forEach((layer, slot) => {
      if (!layer) return;
      const { treatment } = layer.region;
      if (treatment.kind === 'cover' ? treatment.fill === 'solid' : this.tileOf(layer) > 0)
        flat[slot] = 1;
    });
    return flat;
  }

  private methodOf(layer: Layer) {
    const { treatment } = layer.region;
    return treatment.kind === 'background' ? METHODS[treatment.method] : null;
  }

  /** Side of the squares a layer's method works in; 0 when it has none. */
  private tileOf(layer: Layer): number {
    const { treatment } = layer.region;
    if (treatment.kind !== 'background') return 0;
    return METHODS[treatment.method].pixels?.tile?.(treatment.strength, this.base) ?? 0;
  }

  /** `rect` grown to the whole squares of the layer's method, within the image. */
  private snap(layer: Layer, rect: Rect): Rect {
    const tile = this.tileOf(layer);
    if (!tile || isEmpty(rect)) return rect;
    return {
      x0: Math.floor(rect.x0 / tile) * tile,
      y0: Math.floor(rect.y0 / tile) * tile,
      x1: Math.min(this.width, Math.ceil(rect.x1 / tile) * tile),
      y1: Math.min(this.height, Math.ceil(rect.y1 / tile) * tile),
    };
  }

  /** Everywhere a layer can change a pixel. */
  private extent(layer: Layer): Rect {
    return this.snap(layer, layer.rect);
  }

  // ---- Layers: a region's coverage, kept between updates ----

  private build(region: Region, mark: (layer: Layer, rect: Rect) => void): Layer {
    let slot = this.slots.indexOf(null, 1);
    if (slot < 0) slot = this.slots.length;
    const layer: Layer = {
      region: { ...region, parts: [] },
      slot,
      order: 0,
      rect: { ...EMPTY_RECT },
      cover: new Uint8Array(0),
    };
    this.slots[slot] = layer;
    for (const part of region.parts) this.paint(layer, part);
    layer.region = region;
    mark(layer, layer.rect);
    return layer;
  }

  private drop(layer: Layer, mark: (layer: Layer, rect: Rect) => void): void {
    mark(layer, layer.rect);
    this.slots[layer.slot] = null;
  }

  /**
   * Bring `layer` to `region` if that only takes more parts or another treatment; false if the
   * layer has to be built again.
   */
  private extend(
    layer: Layer,
    region: Region,
    mark: (layer: Layer, rect: Rect, wasCover?: boolean) => void,
  ): boolean {
    const before = layer.region;
    if (before === region) return true;
    if (before.parts.length > region.parts.length) return false;
    if (!before.parts.every((part, i) => samePart(part, region.parts[i]))) return false;
    const wasCover = isCover(layer);
    // A cover takes brushes otherwise (shapeIn()).
    if (wasCover !== (region.treatment.kind === 'cover')) return false;
    if (!sameTreatment(before, region)) {
      mark(layer, layer.rect, wasCover);
      layer.region = region;
      mark(layer, layer.rect, wasCover);
    }
    layer.region = region;
    for (const part of region.parts.slice(before.parts.length)) {
      mark(layer, this.paint(layer, part), wasCover);
    }
    return true;
  }

  /** Add a part's coverage to a layer, or take it out; returns where coverage may have changed. */
  private paint(layer: Layer, part: Part): Rect {
    const painted = shapeIn(layer.region, part);
    const bounds = clipRect(boundsOf(painted, this.scale), this.width, this.height);
    if (isEmpty(bounds)) return bounds;
    if (part.mode === 'add') this.resize(layer, union(layer.rect, bounds));
    const area = intersect(bounds, layer.rect);
    if (isEmpty(area)) return area;
    const shape = coverage(painted, this.scale, area, this.base);
    const stride = layer.rect.x1 - layer.rect.x0;
    const width = area.x1 - area.x0;
    for (let y = area.y0; y < area.y1; y++) {
      let i = (y - layer.rect.y0) * stride + area.x0 - layer.rect.x0;
      let s = (y - area.y0) * width;
      for (let x = area.x0; x < area.x1; x++, i++, s++) {
        if (shape[s] !== 0) layer.cover[i] = combine(layer.cover[i], shape[s], part.mode);
      }
    }
    return area;
  }

  private resize(layer: Layer, rect: Rect): void {
    const old = layer.rect;
    if (rect.x0 === old.x0 && rect.y0 === old.y0 && rect.x1 === old.x1 && rect.y1 === old.y1)
      return;
    const width = rect.x1 - rect.x0;
    const cover = new Uint8Array(width * (rect.y1 - rect.y0));
    const oldWidth = old.x1 - old.x0;
    for (let y = old.y0; y < old.y1; y++) {
      const from = (y - old.y0) * oldWidth;
      cover.set(
        layer.cover.subarray(from, from + oldWidth),
        (y - rect.y0) * width + old.x0 - rect.x0,
      );
    }
    layer.rect = rect;
    layer.cover = cover;
  }

  // ---- Covers ----

  /**
   * Make `clean` and `covered` again inside `rects`; returns further rectangles where `clean`
   * changed (an inpainted cover is filled as a whole) or where a background method reads it.
   */
  private fillCovers(layers: Layer[], rects: Rect[]): Rect[] {
    if (rects.length === 0) return [];
    const { width, height, base } = this;
    if (this.clean === base) {
      this.clean = { width, height, data: new Uint8ClampedArray(base.data) };
    }
    this.covered ??= new Uint16Array(width * height);
    const { covered } = this;
    const clean = this.clean.data;
    const whole = { x0: 0, y0: 0, x1: width, y1: height };
    for (const rect of rects) {
      for (let y = rect.y0; y < rect.y1; y++) {
        covered.fill(0, y * width + rect.x0, y * width + rect.x1);
        const from = (y * width + rect.x0) * 4;
        clean.set(base.data.subarray(from, from + (rect.x1 - rect.x0) * 4), from);
      }
    }
    const covers = layers.filter(isCover);
    const hides = (layer: Layer) =>
      isEmpty(layer.rect) ? layer.rect : intersect(grow(layer.rect, this.coverReach), whole);
    for (const layer of covers) {
      for (const rect of rects) {
        const part = intersect(hides(layer), rect);
        if (isEmpty(part)) continue;
        const mask = hidden(layer.cover, layer.rect, part, this.coverReach);
        const w = part.x1 - part.x0;
        for (let y = part.y0; y < part.y1; y++) {
          for (let x = part.x0; x < part.x1; x++) {
            if (mask[(y - part.y0) * w + x - part.x0]) covered[y * width + x] = layer.slot;
          }
        }
      }
    }
    const more: Rect[] = [...rects];
    for (const layer of covers) {
      const { treatment } = layer.region;
      if (treatment.kind !== 'cover') continue;
      const area = hides(layer);
      if (treatment.fill === 'solid') {
        for (const rect of rects) {
          const part = intersect(area, rect);
          for (let y = part.y0; y < part.y1; y++) {
            for (let x = part.x0; x < part.x1; x++) {
              if (covered[y * width + x] !== layer.slot) continue;
              clean.set(treatment.color, (y * width + x) * 4);
            }
          }
        }
        continue;
      }
      // The fill depends on every hidden pixel in and around the cover: all of it is made again.
      const frame = intersect(grow(area, 1), whole);
      if (isEmpty(frame) || !rects.some((rect) => touches(rect, frame))) continue;
      const w = frame.x1 - frame.x0;
      const hole = new Uint8Array(w * (frame.y1 - frame.y0));
      for (let y = frame.y0; y < frame.y1; y++) {
        for (let x = frame.x0; x < frame.x1; x++) {
          if (covered[y * width + x]) hole[(y - frame.y0) * w + x - frame.x0] = 1;
        }
      }
      const filled = inpaint(base, frame, hole);
      for (let y = area.y0; y < area.y1; y++) {
        for (let x = area.x0; x < area.x1; x++) {
          if (covered[y * width + x] !== layer.slot) continue;
          const from = ((y - frame.y0) * w + x - frame.x0) * 3;
          const to = (y * width + x) * 4;
          clean[to] = filled[from];
          clean[to + 1] = filled[from + 1];
          clean[to + 2] = filled[from + 2];
        }
      }
      more.push(area);
    }
    // Background methods read the clean image around their pixels.
    const changed = more.slice();
    for (const layer of layers) {
      const reach = this.methodOf(layer)?.pixels?.reach(1, base) ?? 0;
      if (reach === 0) continue;
      const extent = this.extent(layer);
      for (const rect of more) {
        const read = intersect(grow(rect, reach), extent);
        if (!isEmpty(read)) changed.push(read);
      }
    }
    return changed;
  }

  // ---- Composition ----

  /** Make the pixels, owners and cell fields of `rect` (whole cells) again. */
  private compose(rect: Rect, layers: Layer[]): void {
    const { width, covered } = this;
    const w = rect.x1 - rect.x0;
    const h = rect.y1 - rect.y0;
    const clean = this.clean.data;
    const out = this.pixels.data;
    for (let y = rect.y0; y < rect.y1; y++) {
      const from = (y * width + rect.x0) * 4;
      out.set(clean.subarray(from, from + w * 4), from);
      this.owner.fill(0, y * width + rect.x0, y * width + rect.x1);
    }
    const local = (x: number, y: number) => (y - rect.y0) * w + x - rect.x0;
    const within = (layer: Layer) => intersect(this.extent(layer), rect);
    const coverAt = (layer: Layer, x: number, y: number) =>
      layer.cover[(y - layer.rect.y0) * (layer.rect.x1 - layer.rect.x0) + x - layer.rect.x0];

    // Focus first: it decides where the background methods may act.
    const focusMost = new Uint8Array(w * h); // strongest coverage by a focus region
    const focusSum = new Uint8Array(w * h); // emphasis asked for, 255 = full
    const focusLayers = layers.filter((l) => l.region.treatment.kind === 'focus');
    for (const layer of focusLayers) {
      const { treatment } = layer.region;
      if (treatment.kind !== 'focus') continue;
      const part = within(layer);
      for (let y = part.y0; y < part.y1; y++) {
        for (let x = part.x0; x < part.x1; x++) {
          const c = coverAt(layer, x, y);
          if (c === 0) continue;
          const i = local(x, y);
          if (c > focusMost[i]) focusMost[i] = c;
          focusSum[i] = Math.min(255, focusSum[i] + Math.round(c * treatment.strength));
        }
      }
    }

    const lighter = new Uint8Array(w * h); // 255 = lighter by the full weight
    for (const layer of layers) {
      const { treatment } = layer.region;
      const method = this.methodOf(layer);
      const part = within(layer);
      if (treatment.kind !== 'background' || !method || isEmpty(part)) continue;
      const tile = method.pixels?.tile?.(treatment.strength, this.base);
      const alpha = tile ? this.snapped(layer, part, tile) : null;
      const treated = method.pixels?.apply(this.clean, part, treatment.strength);
      const pw = part.x1 - part.x0;
      const weight = method.lighter ? Math.round(255 * treatment.strength) : 0;
      for (let y = part.y0; y < part.y1; y++) {
        for (let x = part.x0; x < part.x1; x++) {
          const p = y * width + x;
          if (covered?.[p]) continue;
          const q = (y - part.y0) * pw + x - part.x0;
          const i = local(x, y);
          const coverage = alpha ? alpha[q] : coverAt(layer, x, y);
          const a = behindFocus(coverage, focusMost[i]);
          if (a === 0) continue;
          const t = a / 255;
          for (let c = 0; c < 3; c++) {
            const to = treated ? treated[q * 3 + c] : clean[p * 4 + c];
            out[p * 4 + c] += (to - out[p * 4 + c]) * t;
          }
          lighter[i] = Math.round(lighter[i] + (weight - lighter[i]) * t);
          // A focus region with OWNED or more takes it below.
          if (coverage >= OWNED) this.owner[p] = layer.slot;
        }
      }
    }
    for (const layer of focusLayers) {
      const part = within(layer);
      for (let y = part.y0; y < part.y1; y++) {
        for (let x = part.x0; x < part.x1; x++) {
          if (coverAt(layer, x, y) >= OWNED) this.owner[y * width + x] = layer.slot;
        }
      }
    }
    if (covered) {
      for (let y = rect.y0; y < rect.y1; y++) {
        for (let p = y * width + rect.x0; p < y * width + rect.x1; p++) {
          if (covered[p]) this.owner[p] = covered[p];
        }
      }
    }

    for (let cy = rect.y0 >> 3; cy < Math.ceil(rect.y1 / 8); cy++) {
      for (let cx = rect.x0 >> 3; cx < Math.ceil(rect.x1 / 8); cx++) {
        const x1 = Math.min(rect.x1, cx * 8 + 8);
        const y1 = Math.min(rect.y1, cy * 8 + 8);
        let strongest = 0;
        let sum = 0;
        for (let y = cy * 8; y < y1; y++) {
          for (let i = local(cx * 8, y); i < local(x1, y); i++) {
            if (focusSum[i] > strongest) strongest = focusSum[i];
            sum += lighter[i];
          }
        }
        const c = cy * this.cellsX + cx;
        this.focus[c] = strongest / 255;
        this.lighter[c] = sum / (255 * (x1 - cx * 8) * (y1 - cy * 8));
      }
    }
  }

  /**
   * Coverage of `part` with the layer's outline snapped to squares of `tile` pixels: a square is
   * in when at least half of it is covered.
   */
  private snapped(layer: Layer, part: Rect, tile: number): Uint8Array {
    const { rect, cover } = layer;
    const stride = rect.x1 - rect.x0;
    const w = part.x1 - part.x0;
    const out = new Uint8Array(w * (part.y1 - part.y0));
    for (let ty = Math.floor(part.y0 / tile) * tile; ty < part.y1; ty += tile) {
      const bottom = Math.min(this.height, ty + tile);
      for (let tx = Math.floor(part.x0 / tile) * tile; tx < part.x1; tx += tile) {
        const right = Math.min(this.width, tx + tile);
        let sum = 0;
        for (let y = Math.max(ty, rect.y0); y < Math.min(bottom, rect.y1); y++) {
          const row = (y - rect.y0) * stride - rect.x0;
          for (let x = Math.max(tx, rect.x0); x < Math.min(right, rect.x1); x++)
            sum += cover[row + x];
        }
        if (sum * 2 < 255 * (right - tx) * (bottom - ty)) continue;
        for (let y = Math.max(ty, part.y0); y < Math.min(bottom, part.y1); y++) {
          out.fill(
            255,
            (y - part.y0) * w + Math.max(tx, part.x0) - part.x0,
            (y - part.y0) * w + Math.min(right, part.x1) - part.x0,
          );
        }
      }
    }
    return out;
  }
}
