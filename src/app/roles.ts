// What a stroke on the page means, as regions of the document (edit/document.ts), and the rows of
// the region table they make up.
//
// The table has one row per kind of marking: focus, one per background method, one per cover
// colour, one for smooth-filled covers. A row is changed as a whole, as a layer in a paint program
// is; changed into a kind there is a row of already, it joins that row. A row is mostly one
// region; one that was joined is several, with the same treatment.
//
// Painting is exclusive, as in a paint program: a stroke first takes its shape out of every
// region, then adds it to its own row, so the latest paint wins wherever strokes cross. Covers are
// the exception: only another cover or the eraser takes them away. The eraser only takes out.

import type { BackgroundMethod, Edit, EditDoc, Region, Treatment } from '../edit/document.ts';
import { maskShape, type Shape } from '../edit/shape.ts';
import type { Labels } from './labels.ts';

export type Rgb = readonly [number, number, number];

/** What a marking tool paints. */
export type Role =
  | { readonly kind: 'focus' }
  | { readonly kind: 'background'; readonly method: BackgroundMethod }
  | { readonly kind: 'cover'; readonly fill: 'solid'; readonly color: Rgb }
  | { readonly kind: 'cover'; readonly fill: 'inpaint' };

export const METHOD_ORDER: readonly BackgroundMethod[] = ['blur', 'smooth', 'coarse', 'mosaic'];

export const METHOD_NAMES: Readonly<Record<BackgroundMethod, string>> = {
  blur: '模糊',
  smooth: '保边平滑',
  coarse: '粗量化',
  mosaic: '马赛克',
};

/** Colours of the region table, the meter and the outlines on the canvas. */
export const COLORS = {
  focus: '#0067c0',
  blur: '#d97706',
  smooth: '#0e8a7d',
  coarse: '#8f6a00',
  mosaic: '#7c3aed',
  cover: '#c42b1c',
  rest: '#8a8a8a',
  header: '#c8c8c8',
} as const;

const hex = (color: Rgb): string =>
  color.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('');

/**
 * The row of the region table that a role paints into, or that a region of this treatment is in:
 * 'focus', 'background-<method>', 'cover-<rrggbb>' or 'cover-inpaint'.
 */
export function rowKey(of: Role | Treatment): string {
  switch (of.kind) {
    case 'focus':
      return 'focus';
    case 'background':
      return `background-${of.method}`;
    case 'cover':
      return of.fill === 'solid' ? `cover-${hex(of.color)}` : 'cover-inpaint';
  }
}

/** The regions of a row, in document order. */
export const regionsOf = (doc: EditDoc, key: string): Region[] =>
  doc.regions.filter((r) => rowKey(r.treatment) === key);

/** The row a region is in; null if there is no such region. */
export function rowOf(doc: EditDoc, id: string | null): string | null {
  const region = doc.regions.find((r) => r.id === id);
  return region ? rowKey(region.treatment) : null;
}

/** An id for a new region of row `key`: the key itself, unless a region has it already. */
function freshId(doc: EditDoc, key: string): string {
  const ids = new Set(doc.regions.map((r) => r.id));
  let id = key;
  for (let n = 2; ids.has(id); n++) id = `${key}-${n}`;
  return id;
}

/** The treatment of a new region for `role`; `strength` is for background methods (0..1). */
export function treatmentOf(role: Role, strength: number): Treatment {
  switch (role.kind) {
    case 'focus':
      return { kind: 'focus', strength: 1 };
    case 'background':
      return { kind: 'background', method: role.method, strength };
    case 'cover':
      return role.fill === 'solid'
        ? { kind: 'cover', fill: 'solid', color: [role.color[0], role.color[1], role.color[2]] }
        : { kind: 'cover', fill: 'inpaint' };
  }
}

/** Adds `shape` to the row of `role`, making a region for it if the row has none. */
export function addEdit(doc: EditDoc, role: Role, shape: Shape, strength: number): Edit {
  const key = rowKey(role);
  const part = { shape, mode: 'add' as const };
  const region = regionsOf(doc, key).at(-1);
  if (region) return { type: 'add-part', id: region.id, part };
  return {
    type: 'put-region',
    region: { id: freshId(doc, key), treatment: treatmentOf(role, strength), parts: [part] },
  };
}

/**
 * A stroke of a marking tool: the shape leaves every region, then joins the role's. Covers hide
 * something, so only another cover takes their place; the other tools leave them on top.
 */
export function paintEdits(doc: EditDoc, role: Role, shape: Shape, strength: number): Edit[] {
  const erase: Edit =
    role.kind === 'cover' ? { type: 'erase', shape } : { type: 'erase', shape, keepCovers: true };
  return [erase, addEdit(doc, role, shape, strength)];
}

/**
 * Gives row `key` the treatment `to`: another method or strength, another colour or fill. Where
 * there is a row of that kind already, the two become one, with the treatment of the one that was
 * there: as in Figma, where a colour of the selection changed into another one of it is listed
 * once. A row keeps its kind. Empty if nothing changes.
 */
export function treatEdits(doc: EditDoc, key: string, to: Treatment): Edit[] {
  const regions = regionsOf(doc, key);
  if (regions.length === 0 || regions[0].treatment.kind !== to.kind) return [];
  const into = rowKey(to);
  const treatment = (into !== key && regionsOf(doc, into)[0]?.treatment) || to;
  return regions
    .filter((r) => JSON.stringify(r.treatment) !== JSON.stringify(treatment))
    .map((r) => ({ type: 'set-treatment', id: r.id, treatment }));
}

/** The treatment of a row; null if there is no such row. */
export const treatmentOfRow = (doc: EditDoc, key: string): Treatment | null =>
  regionsOf(doc, key)[0]?.treatment ?? null;

/**
 * Marks what no region marks; null if there is nothing. Covers come before everything else, so one
 * takes just that, and not what lies beside it too.
 */
export function restEdit(doc: EditDoc, labels: Labels, role: Role, strength: number): Edit | null {
  const rest = role.kind === 'cover' ? labels.mask((r) => r === null) : labels.unmarked();
  if (!rest) return null;
  return addEdit(doc, role, maskShape(rest.width, rest.height, rest.data), strength);
}

/**
 * Focus becomes background, and background focus. Covers stay. The new background gets the method
 * of the old one: `method`, if that was among them, or else the first; `method` if there was none.
 * It keeps the strength of that row; `strengths` are for a method that had none.
 * Null if there is neither focus nor background.
 */
export function swapEdits(
  doc: EditDoc,
  labels: Labels,
  method: BackgroundMethod,
  strengths: Readonly<Record<BackgroundMethod, number>>,
): Edit[] | null {
  const kindOf = (r: Region | null) => r?.treatment.kind;
  // As the background mask of unmarked(): under what comes first there is no seam.
  const behind = labels.mask((r) => kindOf(r) === 'focus', { under: (r) => kindOf(r) !== 'focus' });
  const front = labels.mask((r) => kindOf(r) === 'background');
  if (!behind && !front) return null;
  const methods = doc.regions.flatMap((r) =>
    r.treatment.kind === 'background' ? [r.treatment.method] : [],
  );
  const next = methods.includes(method) ? method : (methods[0] ?? method);
  // The background keeps the strength of its row.
  const was = treatmentOfRow(doc, rowKey({ kind: 'background', method: next }));
  const strength = was?.kind === 'background' ? was.strength : strengths[next];
  const covers = { regions: doc.regions.filter((r) => kindOf(r) === 'cover') };
  const edits: Edit[] = doc.regions
    .filter((r) => kindOf(r) !== 'cover')
    .map((r) => ({ type: 'remove-region', id: r.id }));
  const put = (role: Role, mask: NonNullable<typeof front>) => {
    const part = { shape: maskShape(mask.width, mask.height, mask.data), mode: 'add' as const };
    const region = { id: freshId(covers, rowKey(role)), treatment: treatmentOf(role, strength) };
    edits.push({ type: 'put-region', region: { ...region, parts: [part] } });
  };
  if (behind) put({ kind: 'background', method: next }, behind);
  if (front) put({ kind: 'focus' }, front);
  return edits;
}

/** Takes away a row, all of it. Nothing for covers, which only the eraser, another cover, undo
 *  and clearing everything take away, and for a row there is not. */
export function removeEdits(doc: EditDoc, key: string | null): Edit[] {
  const regions = key === null ? [] : regionsOf(doc, key);
  if (regions[0]?.treatment.kind === 'cover') return [];
  return regions.map((r) => ({ type: 'remove-region', id: r.id }));
}

/** Removes every region. */
export const clearEdits = (doc: EditDoc): Edit[] =>
  doc.regions.map((r) => ({ type: 'remove-region', id: r.id }));

/** How a region shows in the table and on the canvas. */
export interface Look {
  /** Sorts the table: focus, background methods, covers. */
  rank: number;
  name: string;
  /** The method or fill, shown small after the name. */
  tag: string;
  color: string;
  /** The fill colour of a solid cover. */
  swatch?: string;
}

export function lookOf(region: Region): Look {
  const t = region.treatment;
  switch (t.kind) {
    case 'focus':
      return { rank: 0, name: '主体', tag: '', color: COLORS.focus };
    case 'background':
      return {
        rank: 1 + METHOD_ORDER.indexOf(t.method),
        name: '背景',
        tag: METHOD_NAMES[t.method],
        color: COLORS[t.method],
      };
    case 'cover':
      return t.fill === 'solid'
        ? { rank: 10, name: '遮挡', tag: '纯色', color: COLORS.cover, swatch: `#${hex(t.color)}` }
        : { rank: 11, name: '遮挡', tag: '平滑填充', color: COLORS.cover };
  }
}

export const REST_LOOK: Look = { rank: 20, name: '未标记', tag: '', color: COLORS.rest };

export function parseHexColor(value: string): Rgb | null {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value.trim());
  return m
    ? [Number.parseInt(m[1], 16), Number.parseInt(m[2], 16), Number.parseInt(m[3], 16)]
    : null;
}
