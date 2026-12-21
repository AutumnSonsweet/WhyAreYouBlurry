// What the user did to an image, as plain data: regions in source-image pixels, each with a
// treatment. A document does not depend on the output size or the byte limit, and it survives JSON.
//
// Where regions overlap (see RegionRenderer for how each rule is carried out):
//   1. A cover lies over everything; among covers the later one is on top.
//   2. Focus comes before background: a background region does nothing where a focus region is.
//      Focus regions add up, to at most full strength.
//   3. Among background regions the later one replaces the earlier.

import { boundsOf, parseShape, type Shape } from './shape.ts';

export type BackgroundMethod = 'blur' | 'smooth' | 'coarse' | 'mosaic';

export type Treatment =
  /** Keep this sharp: its blocks weigh more when the bytes are shared out. `strength` 0..1. */
  | { readonly kind: 'focus'; readonly strength: number }
  /**
   * This may lose detail. `blur`: Gaussian blur. `smooth`: edge-preserving smoothing, texture goes
   * and outlines stay. `coarse`: the pixels stay, the blocks weigh less. `mosaic`: pixelation.
   * `strength` 0..1 is how far the method goes.
   */
  | { readonly kind: 'background'; readonly method: BackgroundMethod; readonly strength: number }
  /** Hide what is here: one colour (sRGB, 0..255 each). */
  | {
      readonly kind: 'cover';
      readonly fill: 'solid';
      readonly color: readonly [number, number, number];
    }
  /** Hide what is here: filled in smoothly from the colours around it (diffusion inpainting). */
  | { readonly kind: 'cover'; readonly fill: 'inpaint' };

/** A shape added to a region or, with the eraser, taken out of it. */
export interface Part {
  readonly shape: Shape;
  readonly mode: 'add' | 'subtract';
}

export interface Region {
  readonly id: string;
  readonly treatment: Treatment;
  /** Applied in order: an added shape joins the region, a subtracted one is cut out of it. */
  readonly parts: readonly Part[];
}

export interface EditDoc {
  /** In the order they were made; later ones are on top. */
  readonly regions: readonly Region[];
}

export const EMPTY_DOC: EditDoc = Object.freeze({ regions: [] });

/** Most regions a document may have, and most parts a region may have. */
export const MAX_REGIONS = 10_000;
export const MAX_PARTS = 10_000;

/** One undoable step. */
export type Edit =
  /** Adds the region on top, or replaces the one with the same id where it is. */
  | { readonly type: 'put-region'; readonly region: Region }
  | { readonly type: 'remove-region'; readonly id: string }
  | { readonly type: 'set-treatment'; readonly id: string; readonly treatment: Treatment }
  /** Extends one region by a shape, or cuts the shape out of it. */
  | { readonly type: 'add-part'; readonly id: string; readonly part: Part }
  /** The eraser: cuts the shape out of every region it can touch, or of all but the covers. */
  | { readonly type: 'erase'; readonly shape: Shape; readonly keepCovers?: true };

const overlaps = (a: ReturnType<typeof boundsOf>, b: ReturnType<typeof boundsOf>): boolean =>
  a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

/**
 * The document after `edit`. Untouched regions are the same objects as before, which is what lets
 * a renderer see how little changed. An edit that names a region the document does not have
 * changes nothing.
 */
export function applyEdit(doc: EditDoc, edit: Edit): EditDoc {
  const change = (id: string, to: (region: Region) => Region): EditDoc => {
    const at = doc.regions.findIndex((r) => r.id === id);
    if (at < 0) return doc;
    const regions = [...doc.regions];
    regions[at] = to(regions[at]);
    return { regions };
  };
  switch (edit.type) {
    case 'put-region': {
      const at = doc.regions.findIndex((r) => r.id === edit.region.id);
      if (at < 0) return { regions: [...doc.regions, edit.region] };
      return change(edit.region.id, () => edit.region);
    }
    case 'remove-region':
      return doc.regions.some((r) => r.id === edit.id)
        ? { regions: doc.regions.filter((r) => r.id !== edit.id) }
        : doc;
    case 'set-treatment':
      return change(edit.id, (r) => ({ ...r, treatment: edit.treatment }));
    case 'add-part':
      return change(edit.id, (r) => ({ ...r, parts: [...r.parts, edit.part] }));
    case 'erase': {
      const erased = boundsOf(edit.shape);
      const part: Part = { shape: edit.shape, mode: 'subtract' };
      let touched = false;
      const regions = doc.regions.map((r) => {
        if (edit.keepCovers && r.treatment.kind === 'cover') return r;
        const reached = r.parts.some(
          (p) => p.mode === 'add' && overlaps(boundsOf(p.shape), erased),
        );
        if (!reached) return r;
        touched = true;
        return { ...r, parts: [...r.parts, part] };
      });
      return touched ? { regions } : doc;
    }
  }
}

/** Undo and redo: a list of edits and how many of them are applied. */
export class History {
  private edits: Edit[] = [];
  private applied = 0;
  private doc: EditDoc = EMPTY_DOC;

  get current(): EditDoc {
    return this.doc;
  }

  get canUndo(): boolean {
    return this.applied > 0;
  }

  get canRedo(): boolean {
    return this.applied < this.edits.length;
  }

  /** Apply a new edit. Whatever was undone before it can no longer be redone. */
  push(edit: Edit): EditDoc {
    this.edits.length = this.applied;
    this.edits.push(edit);
    this.applied++;
    this.doc = applyEdit(this.doc, edit);
    return this.doc;
  }

  undo(): EditDoc {
    if (this.canUndo) this.moveTo(this.applied - 1);
    return this.doc;
  }

  redo(): EditDoc {
    if (this.canRedo) this.moveTo(this.applied + 1);
    return this.doc;
  }

  /** A copy: changing it does not change the history. Plain data, safe to store as JSON. */
  toJSON(): { edits: Edit[]; applied: number } {
    return { edits: [...this.edits], applied: this.applied };
  }

  /** Rebuild from what toJSON() returned, after a trip through JSON. Throws on malformed input. */
  static fromJSON(json: unknown): History {
    const history = new History();
    const { edits, applied } = (json ?? {}) as { edits?: unknown; applied?: unknown };
    if (!Array.isArray(edits)) throw new TypeError('history: edits must be an array');
    history.edits = edits.map(parseEdit);
    if (
      !Number.isInteger(applied) ||
      (applied as number) < 0 ||
      (applied as number) > edits.length
    ) {
      throw new TypeError('history: applied is out of range');
    }
    history.moveTo(applied as number);
    return history;
  }

  private moveTo(applied: number): void {
    // Replaying keeps every untouched region the same object as long as the edits before it are
    // the same, which a renderer relies on to redo only the difference.
    const from = applied >= this.applied ? this.applied : 0;
    const start = applied >= this.applied ? this.doc : EMPTY_DOC;
    this.applied = applied;
    this.doc = this.edits.slice(from, applied).reduce(applyEdit, start);
  }
}

// ---- Validation of documents that come from outside ----

const inUnit = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const METHODS: readonly string[] = ['blur', 'smooth', 'coarse', 'mosaic'];

function parseTreatment(value: unknown): Treatment {
  const t = value as { kind?: unknown; [key: string]: unknown } | null;
  if (t?.kind === 'focus') {
    if (!inUnit(t.strength)) throw new TypeError('treatment: strength must be within 0..1');
    return { kind: 'focus', strength: t.strength };
  }
  if (t?.kind === 'background') {
    if (!METHODS.includes(t.method as string)) throw new TypeError('treatment: unknown method');
    if (!inUnit(t.strength)) throw new TypeError('treatment: strength must be within 0..1');
    return { kind: 'background', method: t.method as BackgroundMethod, strength: t.strength };
  }
  if (t?.kind === 'cover') {
    if (t.fill === 'inpaint') return { kind: 'cover', fill: 'inpaint' };
    if (t.fill !== 'solid') throw new TypeError('treatment: unknown fill');
    const color = t.color;
    if (
      !Array.isArray(color) ||
      color.length !== 3 ||
      !color.every((c) => typeof c === 'number' && c >= 0 && c <= 255)
    ) {
      throw new TypeError('treatment: color must be three numbers within 0..255');
    }
    return { kind: 'cover', fill: 'solid', color: [color[0], color[1], color[2]] };
  }
  throw new TypeError('treatment: unknown kind');
}

function parsePart(value: unknown): Part {
  const p = value as { shape?: unknown; mode?: unknown } | null;
  if (p?.mode !== 'add' && p?.mode !== 'subtract') throw new TypeError('part: unknown mode');
  return { shape: parseShape(p.shape), mode: p.mode };
}

function parseRegion(value: unknown): Region {
  const r = value as { id?: unknown; treatment?: unknown; parts?: unknown } | null;
  if (!r || typeof r.id !== 'string') throw new TypeError('region: id must be a string');
  if (!Array.isArray(r.parts)) throw new TypeError('region: parts must be an array');
  if (r.parts.length > MAX_PARTS) throw new TypeError('region: too many parts');
  return { id: r.id, treatment: parseTreatment(r.treatment), parts: r.parts.map(parsePart) };
}

/** An edit from parsed JSON, checked field by field. Throws TypeError on malformed input. */
export function parseEdit(value: unknown): Edit {
  const e = value as { type?: unknown; [key: string]: unknown } | null;
  const id = () => {
    if (typeof e?.id !== 'string') throw new TypeError('edit: id must be a string');
    return e.id;
  };
  switch (e?.type) {
    case 'put-region':
      return { type: 'put-region', region: parseRegion(e.region) };
    case 'remove-region':
      return { type: 'remove-region', id: id() };
    case 'set-treatment':
      return { type: 'set-treatment', id: id(), treatment: parseTreatment(e.treatment) };
    case 'add-part':
      return { type: 'add-part', id: id(), part: parsePart(e.part) };
    case 'erase':
      return {
        type: 'erase',
        shape: parseShape(e.shape),
        ...(e.keepCovers === true && { keepCovers: true }),
      };
    default:
      throw new TypeError('edit: unknown type');
  }
}

/** A document from parsed JSON, checked field by field. Throws TypeError on malformed input. */
export function parseDoc(value: unknown): EditDoc {
  const d = value as { regions?: unknown } | null;
  if (!d || !Array.isArray(d.regions)) throw new TypeError('document: regions must be an array');
  if (d.regions.length > MAX_REGIONS) throw new TypeError('document: too many regions');
  const regions = d.regions.map(parseRegion);
  if (new Set(regions.map((r) => r.id)).size !== regions.length) {
    throw new TypeError('document: region ids must be unique');
  }
  return { regions };
}

const checked = new WeakSet<Region>();

/**
 * Throws TypeError unless `doc` is a valid document. Unlike parseDoc() it makes no copy, and a
 * region object that passed once is not looked at again: documents are not modified in place.
 */
export function checkDoc(doc: EditDoc): void {
  const d = doc as { regions?: unknown } | null;
  if (!d || !Array.isArray(d.regions)) throw new TypeError('document: regions must be an array');
  if (d.regions.length > MAX_REGIONS) throw new TypeError('document: too many regions');
  const ids = new Set<string>();
  for (const region of d.regions as Region[]) {
    if (!checked.has(region)) {
      parseRegion(region);
      checked.add(region);
    }
    ids.add(region.id);
  }
  if (ids.size !== d.regions.length) throw new TypeError('document: region ids must be unique');
}
