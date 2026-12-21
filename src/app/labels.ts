// Which region each pixel counts for, at a reduced size, for the outlines on the canvas and for
// "其余设为背景". It follows the rules of edit/render.ts (covers on top, then focus, then the
// later background region; see also edit/claim.ts) without rendering any pixels, and redoes only
// what an edit changed. What it shows as covered is never less than what is.
// The worker's region table stays the authority on numbers; this is what the page draws.

import { combine, coverReach, hidden, OWNED, shapeIn } from '../edit/claim.ts';
import type { EditDoc, Part, Region } from '../edit/document.ts';
import { boundsOf, coverage, type Scale } from '../edit/shape.ts';
import { clipRect, EMPTY_RECT, isEmpty, type Rect, union } from '../image.ts';

/** Mask pixels the unmarked part reaches over its edges (see unmarked()). */
const GROW = 2;

/** Longest side and most pixels of the raster. */
export const LABEL_MAX_SIDE = 2048;
export const LABEL_MAX_PIXELS = 3e6;

interface Layer {
  region: Region;
  /** Coverage 0..255 over the whole raster. */
  cover: Uint8Array;
  /** Where cover can be above 0. */
  rect: Rect;
}

interface Size {
  width: number;
  height: number;
}

interface Mask {
  width: number;
  height: number;
  data: Uint8Array;
}

interface MaskOptions {
  under?: (region: Region) => boolean;
  grow?: number;
  maxSide?: number;
}

const isCover = (region: Region): boolean => region.treatment.kind === 'cover';

export function labelSize(width: number, height: number): Size {
  const f = Math.min(
    1,
    LABEL_MAX_SIDE / Math.max(width, height),
    Math.sqrt(LABEL_MAX_PIXELS / (width * height)),
  );
  return { width: Math.max(1, Math.round(width * f)), height: Math.max(1, Math.round(height * f)) };
}

export class Labels {
  readonly width: number;
  readonly height: number;
  /**
   * Per pixel, row-major: 0 for no region, else 1 + the index of the region in `regions`.
   */
  readonly owner: Uint8Array;
  /** The regions `owner` refers to, in document order. */
  regions: Region[] = [];
  /** Goes up with every change of `owner` or `regions`. */
  version = 0;

  private readonly source: Size;
  private readonly scale: Scale;
  /** Raster pixels covers grow by; see growth(). */
  private reach = 0;
  private layers = new Map<string, Layer>();
  private doc: EditDoc | null = null;
  /** Pixels of each value in `owner`. */
  private readonly tally = new Uint32Array(256);
  /** What changed since the last takeChanged(). */
  private untaken: Rect = { ...EMPTY_RECT };

  /** @param source size of the picture the document's coordinates refer to */
  constructor(source: Size) {
    this.source = { width: source.width, height: source.height };
    const size = labelSize(source.width, source.height);
    this.width = size.width;
    this.height = size.height;
    this.scale = { x: size.width / source.width, y: size.height / source.height };
    this.owner = new Uint8Array(size.width * size.height);
    this.tally[0] = this.owner.length;
  }

  /**
   * Brings the raster to `doc`, rendered at the size `output`, which decides how far covers grow;
   * returns the area that changed, empty if none.
   */
  update(doc: EditDoc, output: Size = this.source): Rect {
    const before = this.reach;
    this.reach = this.growth(output);
    if (doc === this.doc && this.reach === before) return { ...EMPTY_RECT };
    const covers = [...doc.regions, ...this.regions].some(isCover);
    const by = covers ? Math.max(before, this.reach) : 0;
    let changed: Rect = { ...EMPTY_RECT };
    const mark = (rect: Rect) => {
      if (isEmpty(rect)) return;
      const { x0, y0, x1, y1 } = rect;
      const grown = { x0: x0 - by, y0: y0 - by, x1: x1 + by, y1: y1 + by };
      changed = isEmpty(changed) ? grown : union(changed, grown);
    };
    const next = new Map<string, Layer>();
    const oldOrder = this.doc ? this.doc.regions.map((r) => r.id) : [];
    for (const region of doc.regions) {
      const old = this.layers.get(region.id);
      if (old && this.extend(old, region, mark)) next.set(region.id, old);
      else {
        if (old) mark(old.rect);
        const layer = this.build(region);
        mark(layer.rect);
        next.set(region.id, layer);
      }
    }
    for (const [id, old] of this.layers) if (!next.has(id)) mark(old.rect);
    if (this.reach !== before)
      for (const layer of next.values()) if (isCover(layer.region)) mark(layer.rect);
    // `owner` holds the index, and the order decides between backgrounds.
    doc.regions.forEach((r, i) => {
      if (oldOrder.includes(r.id) && oldOrder[i] !== r.id) mark((next.get(r.id) as Layer).rect);
    });
    this.layers = next;
    this.doc = doc;
    this.regions = [...doc.regions];
    this.version++;
    if (this.regions.length > 255) throw new RangeError('labels: more than 255 regions');
    if (!isEmpty(changed)) {
      const rect = clipRect(changed, this.width, this.height);
      this.count(rect, -1);
      this.decide(rect);
      this.count(rect, 1);
      this.untaken = isEmpty(this.untaken) ? rect : union(this.untaken, rect);
    }
    return changed;
  }

  /**
   * The area of the raster that changed since the last call, empty if none; for the one drawing
   * the raster (ui/overlay.ts), so that it need not compare it with what it drew.
   */
  takeChanged(): Rect {
    const rect = this.untaken;
    this.untaken = { ...EMPTY_RECT };
    return rect;
  }

  /** Raster pixels of each owner: of what no region marks first, then of `regions`. */
  counts(): readonly number[] {
    return [...this.tally.subarray(0, this.regions.length + 1)];
  }

  /** Share of the raster no region marks. */
  unmarkedShare(): number {
    return this.tally[0] / this.owner.length;
  }

  /** The index into `regions` of the region at a raster pixel; -1 for none. */
  regionAt(x: number, y: number): number {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return -1;
    return this.owner[y * this.width + x] - 1;
  }

  /**
   * A mask for a background region over what no region marks, at most `maxSide` pixels on its
   * longer side. It also covers focus regions and covers, which come first and decide there
   * anyway: a mosaic averages its mask over whole cells, and a cell that straddles the edge of a
   * focus region would otherwise fall below half and leave a sliver unmarked. Against other
   * background regions it reaches two mask pixels over the edge, so that nothing is left once it
   * is stretched back over the picture. Null when everything is marked.
   */
  unmarked(maxSide = 1024): Mask | null {
    const background = (r: Region) => r.treatment.kind === 'background';
    return this.mask((r) => r === null, { under: (r) => !background(r), grow: GROW, maxSide });
  }

  /**
   * A mask over the pixels `wanted` says yes to, given their region (null for none), at most
   * `maxSide` pixels on its longer side; every mask pixel they touch, and `grow` more around. It
   * also takes in the regions `under` says yes to, if there is anything wanted at all. Null when
   * there is not.
   */
  mask(
    wanted: (region: Region | null) => boolean,
    { under = () => false, grow = 0, maxSide = 1024 }: MaskOptions = {},
  ): Mask | null {
    const f = Math.min(1, maxSide / Math.max(this.width, this.height));
    const width = Math.max(1, Math.round(this.width * f));
    const height = Math.max(1, Math.round(this.height * f));
    const data = new Uint8Array(width * height);
    const wants = [null, ...this.regions].map(wanted);
    const takes = wants.map((w, i) => w || (i > 0 && under(this.regions[i - 1])));
    let any = false;
    for (let y = 0; y < this.height; y++) {
      // Each raster pixel marks the mask pixels it overlaps, and their neighbours.
      const my0 = Math.max(0, Math.floor((y * height) / this.height) - grow);
      const my1 = Math.min(height - 1, Math.floor(((y + 1) * height - 1) / this.height) + grow);
      for (let x = 0; x < this.width; x++) {
        const owner = this.owner[y * this.width + x];
        if (!takes[owner]) continue;
        if (wants[owner]) any = true;
        const mx0 = Math.max(0, Math.floor((x * width) / this.width) - grow);
        const mx1 = Math.min(width - 1, Math.floor(((x + 1) * width - 1) / this.width) + grow);
        for (let my = my0; my <= my1; my++) data.fill(255, my * width + mx0, my * width + mx1 + 1);
      }
    }
    return any ? { width, height, data } : null;
  }

  /**
   * How far covers reach beyond their shape on an output of this size, in raster pixels. Where the
   * two grids differ, a pixel of the output touched by the shape is hidden whole.
   */
  private growth(output: Size): number {
    const { source } = this;
    const reach = coverReach({ x: output.width / source.width, y: output.height / source.height });
    const per = Math.max(this.width / output.width, this.height / output.height);
    return per === 1 ? reach : Math.ceil((reach + 1) * per);
  }

  private build(region: Region): Layer {
    const layer: Layer = {
      region: { ...region, parts: [] },
      cover: new Uint8Array(this.width * this.height),
      rect: { ...EMPTY_RECT },
    };
    for (const part of region.parts) this.paint(layer, part);
    layer.region = region;
    return layer;
  }

  /** Brings a layer to `region` if that only takes more parts; false if it must be built again. */
  private extend(layer: Layer, region: Region, mark: (rect: Rect) => void): boolean {
    const before = layer.region;
    if (before === region) return true;
    if (before.parts.length > region.parts.length) return false;
    // A cover takes brushes otherwise (shapeIn()).
    if (isCover(before) !== isCover(region)) return false;
    for (let i = 0; i < before.parts.length; i++) {
      if (before.parts[i].shape !== region.parts[i].shape) return false;
      if (before.parts[i].mode !== region.parts[i].mode) return false;
    }
    if (JSON.stringify(before.treatment) !== JSON.stringify(region.treatment)) mark(layer.rect);
    for (const part of region.parts.slice(before.parts.length)) mark(this.paint(layer, part));
    layer.region = region;
    return true;
  }

  private paint(layer: Layer, part: Part): Rect {
    const painted = shapeIn(layer.region, part);
    const bounds = clipRect(boundsOf(painted, this.scale), this.width, this.height);
    if (isEmpty(bounds)) return bounds;
    const area =
      part.mode === 'add'
        ? bounds
        : clipRect(
            {
              x0: Math.max(bounds.x0, layer.rect.x0),
              y0: Math.max(bounds.y0, layer.rect.y0),
              x1: Math.min(bounds.x1, layer.rect.x1),
              y1: Math.min(bounds.y1, layer.rect.y1),
            },
            this.width,
            this.height,
          );
    if (isEmpty(area)) return area;
    if (part.mode === 'add')
      layer.rect = isEmpty(layer.rect) ? { ...area } : union(layer.rect, area);
    const shape = coverage(painted, this.scale, area, this);
    const w = area.x1 - area.x0;
    for (let y = area.y0; y < area.y1; y++) {
      let i = y * this.width + area.x0;
      let s = (y - area.y0) * w;
      for (let x = area.x0; x < area.x1; x++, i++, s++) {
        if (shape[s] !== 0) layer.cover[i] = combine(layer.cover[i], shape[s], part.mode);
      }
    }
    return area;
  }

  private count({ x0, y0, x1, y1 }: Rect, by: number): void {
    const { owner, tally, width } = this;
    for (let y = y0; y < y1; y++)
      for (let p = y * width + x0; p < y * width + x1; p++) tally[owner[p]] += by;
  }

  /** Decides the owner of every pixel of `rect` (see edit/render.ts, compose()). */
  private decide(rect: Rect): void {
    const { width } = this;
    const ordered = this.regions.map((region, i) => ({
      layer: this.layers.get(region.id) as Layer,
      label: i + 1,
    }));
    const focus = ordered.filter((o) => o.layer.region.treatment.kind === 'focus');
    const background = ordered.filter((o) => o.layer.region.treatment.kind === 'background');
    for (let y = rect.y0; y < rect.y1; y++) {
      for (let p = y * width + rect.x0; p < y * width + rect.x1; p++) {
        let owner = 0;
        for (const o of background) if (o.layer.cover[p] >= OWNED) owner = o.label;
        for (const o of focus) if (o.layer.cover[p] >= OWNED) owner = o.label;
        this.owner[p] = owner;
      }
    }
    const whole = { x0: 0, y0: 0, x1: width, y1: this.height };
    for (const { layer, label } of ordered) {
      if (!isCover(layer.region)) continue;
      const hides = hidden(layer.cover, whole, rect, this.reach);
      const w = rect.x1 - rect.x0;
      for (let y = rect.y0, i = 0; y < rect.y1; y++) {
        for (let p = y * width + rect.x0; p < y * width + rect.x0 + w; p++, i++) {
          if (hides[i]) this.owner[p] = label;
        }
      }
    }
  }
}
