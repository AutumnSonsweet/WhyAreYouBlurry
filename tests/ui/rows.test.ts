// The rows of the region table: one per kind of marking, each changed as a whole.

import { describe, expect, it } from 'vitest';
import { EditLog } from '../../src/app/edit-log.ts';
import { Labels } from '../../src/app/labels.ts';
import {
  paintEdits,
  removeEdits,
  restEdit,
  rowKey,
  rowOf,
  treatEdits,
} from '../../src/app/roles.ts';
import {
  applyEdit,
  type Edit,
  type EditDoc,
  EMPTY_DOC,
  type Treatment,
} from '../../src/edit/document.ts';
import type { Done } from '../../src/ui/engine.ts';
import { rowsOf } from '../../src/ui/panel.ts';
import { box } from '../helpers.ts';

const focus = { kind: 'focus' } as const;
const blur = { kind: 'background', method: 'blur' } as const;
const mosaic = { kind: 'background', method: 'mosaic' } as const;
const black = { kind: 'cover', fill: 'solid', color: [0, 0, 0] } as const;
const white = { kind: 'cover', fill: 'solid', color: [255, 255, 255] } as const;
const apply = (doc: EditDoc, edits: Edit[]) => edits.reduce(applyEdit, doc);
const paint = (
  doc: EditDoc,
  role: Parameters<typeof paintEdits>[1],
  shape = box(0, 0, 10, 10),
  strength = 1,
) => apply(doc, paintEdits(doc, role, shape, strength));
const mosaicAt = (strength: number): Treatment => ({
  kind: 'background',
  method: 'mosaic',
  strength,
});

/** The table of `doc` on a 100 × 100 picture, before any result: key, area and treatment. */
function table(doc: EditDoc) {
  const labels = new Labels({ width: 100, height: 100 });
  labels.update(doc);
  return rowsOf(labels, null, true).map((r) => ({
    key: r.key,
    area: Math.round(r.area * 100) / 100,
    treatment: r.treatment,
  }));
}

/** The row of the pixel at (x, y) on a 100 × 100 picture; null for none. */
function rowAt(doc: EditDoc, x: number, y: number): string | null {
  const labels = new Labels({ width: 100, height: 100 });
  labels.update(doc);
  const region = labels.regions[labels.regionAt(x, y)];
  return region ? rowKey(region.treatment) : null;
}

describe('rows of the region table', () => {
  it('are one per kind of marking, named as the marks were', () => {
    expect(rowKey(focus)).toBe('focus');
    expect(rowKey({ kind: 'focus', strength: 0.5 })).toBe('focus');
    expect(rowKey(mosaicAt(0.2))).toBe('background-mosaic');
    expect(rowKey(black)).toBe('cover-000000');
    expect(rowKey({ kind: 'cover', fill: 'inpaint' })).toBe('cover-inpaint');
  });

  it('take another method and strength, all of the row at once', () => {
    let doc = paint(EMPTY_DOC, blur, box(0, 0, 50, 100), 0.6);
    doc = paint(doc, focus, box(60, 0, 40, 100));
    const edits = treatEdits(doc, 'background-blur', mosaicAt(0.3));
    const after = apply(doc, edits);
    expect(table(after)).toEqual([
      { key: 'focus', area: 0.4, treatment: { kind: 'focus', strength: 1 } },
      { key: 'background-mosaic', area: 0.5, treatment: mosaicAt(0.3) },
      { key: '', area: 0.1, treatment: null },
    ]);
    expect(rowAt(after, 25, 50)).toBe('background-mosaic');
    // The region stays where it was: picked in the table, it is still picked.
    expect(after.regions.map((r) => r.id)).toEqual(doc.regions.map((r) => r.id));
    expect(rowOf(after, doc.regions[0].id)).toBe('background-mosaic');
    expect(treatEdits(after, 'background-mosaic', mosaicAt(0.3))).toEqual([]);
  });

  it('are undone and redone as one step, and come back after a reload', () => {
    const log = new EditLog();
    log.push(paintEdits(log.doc, blur, box(0, 0, 50, 100), 0.6));
    const before = log.doc;
    expect(log.push(treatEdits(log.doc, 'background-blur', mosaicAt(0.6)))).toBe(true);
    expect(log.push(treatEdits(log.doc, 'background-mosaic', mosaicAt(0.25)))).toBe(true);
    const after = log.doc;
    const reloaded = EditLog.fromJSON(JSON.parse(JSON.stringify(log)));
    expect(reloaded.doc).toEqual(after);
    expect(table(reloaded.doc)[0]).toEqual({
      key: 'background-mosaic',
      area: 0.5,
      treatment: mosaicAt(0.25),
    });
    log.undo();
    expect(table(log.doc)[0].treatment).toEqual(mosaicAt(0.6));
    log.undo();
    expect(log.doc).toBe(before);
    log.redo();
    log.redo();
    expect(log.doc).toBe(after);
    reloaded.undo();
    reloaded.undo();
    expect(reloaded.doc).toEqual(before);
  });

  it('meet a row of the same method by joining it, with the strength of that row', () => {
    let doc = paint(EMPTY_DOC, blur, box(0, 0, 50, 100), 0.6);
    doc = paint(doc, mosaic, box(50, 0, 30, 100), 0.9);
    const joined = apply(doc, treatEdits(doc, 'background-blur', mosaicAt(0.6)));
    // As in Figma, where a colour changed into one the selection has is listed once: the mosaic
    // there was looks as it did, and what was blurred takes it on.
    expect(table(joined)).toEqual([
      { key: 'background-mosaic', area: 0.8, treatment: mosaicAt(0.9) },
      { key: '', area: 0.2, treatment: null },
    ]);
    expect(joined.regions.map((r) => r.treatment)).toEqual([mosaicAt(0.9), mosaicAt(0.9)]);
    // From then on it is one row: its strength, and deleting it, take all of it.
    const weaker = apply(joined, treatEdits(joined, 'background-mosaic', mosaicAt(0.2)));
    expect(weaker.regions.map((r) => r.treatment)).toEqual([mosaicAt(0.2), mosaicAt(0.2)]);
    expect(apply(joined, removeEdits(joined, 'background-mosaic'))).toEqual(EMPTY_DOC);
    // Undone, the two rows are back as they were.
    const log = new EditLog();
    log.push(paintEdits(log.doc, blur, box(0, 0, 50, 100), 0.6));
    log.push(paintEdits(log.doc, mosaic, box(50, 0, 30, 100), 0.9));
    const two = log.doc;
    log.push(treatEdits(log.doc, 'background-blur', mosaicAt(0.6)));
    log.undo();
    expect(log.doc).toBe(two);
    expect(table(log.doc).map((r) => r.key)).toEqual(['background-blur', 'background-mosaic', '']);
  });

  it('take new marks of their kind, and leave other kinds to rows of their own', () => {
    let doc = paint(EMPTY_DOC, blur, box(0, 0, 50, 100), 0.6);
    // The row of blur becomes mosaic: marking with blur again starts a row of blur.
    doc = apply(doc, [{ type: 'set-treatment', id: doc.regions[0].id, treatment: mosaicAt(0.6) }]);
    doc = paint(doc, blur, box(60, 0, 10, 10), 1);
    expect(rowAt(doc, 25, 50)).toBe('background-mosaic');
    expect(rowAt(doc, 65, 5)).toBe('background-blur');
    expect(new Set(doc.regions.map((r) => r.id)).size).toBe(doc.regions.length);
    // Mosaic goes into the row there is.
    const more = paint(doc, mosaic, box(80, 0, 10, 10), 1);
    expect(more.regions).toHaveLength(2);
    expect(rowAt(more, 85, 5)).toBe('background-mosaic');
    expect(table(more).find((r) => r.key === 'background-mosaic')?.treatment).toEqual(
      mosaicAt(0.6),
    );
    // The rest, too.
    const labels = new Labels({ width: 100, height: 100 });
    labels.update(more);
    const rest = apply(more, [restEdit(more, labels, mosaic, 1) as Edit]);
    expect(rest.regions).toHaveLength(2);
    expect(table(rest).map((r) => r.key)).toEqual(['background-blur', 'background-mosaic']);
  });

  it('of covers change colour or fill, and stay covers', () => {
    let doc = paint(EMPTY_DOC, black, box(0, 0, 20, 20));
    doc = paint(doc, white, box(40, 0, 20, 20));
    doc = paint(doc, focus, box(0, 50, 20, 20));
    const red: Treatment = { kind: 'cover', fill: 'solid', color: [255, 0, 0] };
    expect(rowAt(apply(doc, treatEdits(doc, 'cover-000000', red)), 10, 10)).toBe('cover-ff0000');
    const joined = apply(
      doc,
      treatEdits(doc, 'cover-000000', { ...white, color: [255, 255, 255] }),
    );
    expect(table(joined).map((r) => r.key)).toEqual(['focus', 'cover-ffffff', '']);
    const filled = apply(doc, treatEdits(doc, 'cover-ffffff', { kind: 'cover', fill: 'inpaint' }));
    expect(rowAt(filled, 50, 10)).toBe('cover-inpaint');
    // No row changes kind here: a cover hides something, and focus is no method.
    expect(treatEdits(doc, 'cover-000000', mosaicAt(1))).toEqual([]);
    expect(treatEdits(doc, 'focus', mosaicAt(1))).toEqual([]);
    expect(treatEdits(doc, 'background-blur', mosaicAt(1))).toEqual([]);
    // Black again, after black became red: a row of black, not more of the red.
    const recoloured = apply(doc, treatEdits(doc, 'cover-000000', red));
    const again = paint(recoloured, black, box(80, 80, 10, 10));
    expect(rowAt(again, 85, 85)).toBe('cover-000000');
    expect(rowAt(again, 10, 10)).toBe('cover-ff0000');
  });

  it('are deleted whole, but for covers', () => {
    let doc = paint(EMPTY_DOC, blur, box(0, 0, 50, 100), 0.6);
    doc = paint(doc, mosaic, box(50, 0, 30, 100), 0.9);
    doc = paint(doc, black, box(90, 0, 10, 10));
    doc = apply(
      doc,
      treatEdits(doc, 'background-mosaic', { kind: 'background', method: 'blur', strength: 0.9 }),
    );
    expect(removeEdits(doc, 'background-blur')).toHaveLength(2);
    expect(apply(doc, removeEdits(doc, 'background-blur')).regions.map((r) => r.id)).toEqual([
      'cover-000000',
    ]);
    expect(removeEdits(doc, 'cover-000000')).toEqual([]);
    expect(removeEdits(doc, 'focus')).toEqual([]);
  });

  it('add up what their regions take in the result', () => {
    let doc = paint(EMPTY_DOC, blur, box(0, 0, 50, 100), 0.6);
    doc = paint(doc, mosaic, box(50, 0, 30, 100), 0.9);
    doc = apply(doc, treatEdits(doc, 'background-blur', mosaicAt(0.9)));
    const labels = new Labels({ width: 100, height: 100 });
    labels.update(doc);
    const [a, b] = doc.regions.map((r) => r.id);
    const row = (id: string | null, pixels: number, bytes: number, psnr: number) => ({
      id,
      pixels,
      bytes,
      bitsPerPixel: (bytes * 8) / pixels,
      psnr,
      uneditedPsnr: psnr + 1,
    });
    const done = {
      at: 'done',
      result: { width: 100, height: 100, bytes: new Uint8Array(900) },
      detail: {
        table: {
          rows: [row(a, 5000, 300, 30), row(b, 3000, 200, 40), row(null, 2000, 300, 35)],
          headerBytes: 100,
        },
      },
    } as unknown as Done;
    const rows = rowsOf(labels, done, false);
    expect(rows.map((r) => [r.key, r.area])).toEqual([
      ['background-mosaic', 0.8],
      ['', 0.2],
    ]);
    const taken = rows[0].taken;
    expect(taken?.bytes).toBe(500);
    expect(taken?.bitsPerPixel).toBeCloseTo(0.5, 6);
    // Squared errors add up over the pixels, not decibels.
    const mse = (5000 * 10 ** -3 + 3000 * 10 ** -4) / 8000;
    expect(taken?.psnr).toBeCloseTo(-10 * Math.log10(mse), 6);
    expect(rows[0].anchor).toBe(a);
  });
});
