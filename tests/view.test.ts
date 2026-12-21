import { describe, expect, it } from 'vitest';
import { Labels } from '../src/app/labels.ts';
import { traceOutlines } from '../src/app/outline.ts';
import { BLOCK, heat, rateBlocks } from '../src/app/rate-blocks.ts';
import { paintEdits, removeEdits, restEdit, swapEdits } from '../src/app/roles.ts';
import { maxPercent, parsePercent, percentOf, sizeAt } from '../src/app/size.ts';
import { applyEdit, type Edit, type EditDoc, EMPTY_DOC } from '../src/edit/document.ts';
import { RegionRenderer } from '../src/edit/render.ts';
import { box, brush, solid } from './helpers.ts';

const focus = { kind: 'focus' } as const;
const blur = { kind: 'background', method: 'blur' } as const;
const mosaic = { kind: 'background', method: 'mosaic' } as const;
const black = { kind: 'cover', fill: 'solid', color: [0, 0, 0] } as const;
const apply = (doc: EditDoc, edits: Edit[]) => edits.reduce(applyEdit, doc);
const strengths = { blur: 1, smooth: 1, coarse: 1, mosaic: 1 };

describe('outlines', () => {
  /** The lines as lists of points; whether each one is closed. */
  const trace = (rows: string[]) => {
    const owner = Uint8Array.from(rows.join(''), Number);
    const lines: { points: [number, number][]; closed: boolean }[] = [];
    traceOutlines(owner, rows[0].length, rows.length, {
      moveTo: (x, y) => lines.push({ points: [[x, y]], closed: false }),
      lineTo: (x, y) => lines[lines.length - 1].points.push([x, y]),
      closePath: () => {
        lines[lines.length - 1].closed = true;
      },
    });
    return lines;
  };

  it('go round a region as one closed line, straight runs as one piece', () => {
    const [line, ...more] = trace(['00000000', '01111110', '01111110', '01111110', '00000000']);
    expect(more).toEqual([]);
    expect(line.closed).toBe(true);
    expect(line.points.length).toBeLessThanOrEqual(10);
    const xs = line.points.map((p) => p[0]);
    const ys = line.points.map((p) => p[1]);
    expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]).toEqual([
      1, 7, 1, 4,
    ]);
  });

  it('make a slope of a staircase', () => {
    const size = 40;
    const rows = Array.from({ length: size }, (_, y) =>
      Array.from({ length: size }, (_, x) => (x > y ? '1' : '0')).join(''),
    );
    const lines = trace(rows);
    expect(lines).toHaveLength(1);
    expect(lines[0].points.length).toBeLessThanOrEqual(6);
  });

  it('leave the edge of the picture alone, and cover every border between regions', () => {
    expect(trace(['111', '111'])).toEqual([]);
    const lines = trace(['1122', '1122', '3344']);
    const length = lines.reduce(
      (sum, { points }) =>
        sum +
        points
          .slice(1)
          .reduce((s, p, i) => s + Math.hypot(p[0] - points[i][0], p[1] - points[i][1]), 0),
      0,
    );
    // Two edges down, one more below, four across; corners and ends are cut a little.
    expect(length).toBeGreaterThan(5);
    expect(length).toBeLessThanOrEqual(7.5);
    // Nothing is left over for the next one.
    expect(trace(['111', '111'])).toEqual([]);
  });
});

describe('the rate map', () => {
  it('adds up blocks of 16 × 16 from cells of 8 × 8, also where the picture ends', () => {
    const [width, height] = [40, 20];
    const cellsX = 5;
    const cellsY = 3;
    const bitsPerPixel = new Float32Array(cellsX * cellsY).fill(0.5);
    bitsPerPixel[0] = 4;
    const blocks = rateBlocks({ cellsX, cellsY, bitsPerPixel }, width, height);
    expect([blocks.across, blocks.down]).toEqual([3, 2]);
    expect(blocks.bits[0]).toBeCloseTo(4 * 64 + 0.5 * 192, 3);
    expect(blocks.bitsPerPixel[0]).toBeCloseTo((4 * 64 + 0.5 * 192) / BLOCK ** 2, 5);
    // The last block is 8 × 4 pixels.
    expect(blocks.bits[5]).toBeCloseTo(16, 3);
    expect(blocks.bitsPerPixel[5]).toBeCloseTo(0.5, 5);
    const total = blocks.bits.reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo(0.5 * width * height + 3.5 * 64, 1);
  });

  it('has a scale that gets lighter all the way', () => {
    const light = (t: number) => {
      const f = (v: number) =>
        v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4;
      const [r, g, b] = heat(t);
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    let before = -1;
    for (let i = 0; i <= 100; i++) {
      expect(light(i / 100)).toBeGreaterThan(before);
      before = light(i / 100);
    }
    expect(heat(7)).toEqual(heat(1));
  });
});

describe('the size in percent', () => {
  it('gives whole pixels, and the number back', () => {
    const source = { width: 4000, height: 2638 };
    expect(sizeAt(source, 50)).toEqual({ width: 2000, height: 1319 });
    for (const p of [1, 25, 33, 71, 100])
      expect(percentOf(source, sizeAt(source, p) as { width: number; height: number })).toBe(p);
    expect(percentOf(source, { width: 1426, height: 940 })).toBe(35.7);
    expect(sizeAt({ width: 30, height: 2 }, 1)).toEqual({ width: 1, height: 1 });
  });

  it('keeps to what can be written', () => {
    const large = { width: 8000, height: 6000 };
    expect(sizeAt(large, 100)).toBe(null);
    const most = maxPercent(large);
    expect(sizeAt(large, most)).not.toBe(null);
    expect(sizeAt(large, most + 1)).toBe(null);
  });

  it('reads what is typed', () => {
    for (const [text, percent] of [
      ['50', 50],
      [' 33.5 % ', 33.5],
      ['100％', 100],
      ['1', 1],
    ] as const)
      expect(parsePercent(text)).toBe(percent);
    for (const text of ['', '0', '0.5', '101', '-5', 'abc', '5 0', '1e1'])
      expect(parsePercent(text)).toBe(null);
  });
});

describe('marking the rest, swapping, deleting', () => {
  const size = { width: 400, height: 300 };
  const labelled = (doc: EditDoc) => {
    const labels = new Labels(size);
    labels.update(doc);
    return labels;
  };
  const at = (labels: Labels, x: number, y: number) =>
    labels.regions[labels.regionAt(x, y)]?.id ?? null;

  it('covers the rest without touching what is marked, but for the reach of covers', () => {
    const doc = apply(EMPTY_DOC, paintEdits(EMPTY_DOC, focus, box(100, 100, 120, 80), 1));
    const edit = restEdit(doc, labelled(doc), black, 1);
    if (!edit) throw new Error('nothing to cover');
    const next = applyEdit(doc, edit);
    const labels = labelled(next);
    expect(labels.unmarkedShare()).toBe(0);
    for (const [x, y] of [
      [104, 104],
      [160, 140],
      [215, 175],
    ])
      expect(at(labels, x, y)).toBe('focus');
    for (const [x, y] of [
      [96, 140],
      [0, 0],
      [399, 299],
    ])
      expect(at(labels, x, y)).toBe('cover-000000');
    // And so in the output.
    const white = solid(size.width, size.height, [250, 250, 250]);
    const renderer = new RegionRenderer(white, size.width, size.height);
    renderer.update(next);
    const hidden = (x: number, y: number) =>
      renderer.owner[y * size.width + x] === renderer.slotOf('cover-000000');
    expect([hidden(0, 0), hidden(96, 140), hidden(399, 299)]).toEqual([true, true, true]);
    expect(hidden(160, 140)).toBe(false);
    expect(restEdit(next, labels, black, 1)).toBe(null);
  });

  it('swaps focus and background, under covers that stay', () => {
    let doc = apply(EMPTY_DOC, paintEdits(EMPTY_DOC, focus, box(0, 0, 200, 300), 1));
    const rest = restEdit(doc, labelled(doc), mosaic, 1);
    if (!rest) throw new Error('nothing left');
    doc = applyEdit(doc, rest);
    doc = apply(doc, paintEdits(doc, black, box(150, 100, 100, 50), 1));
    const before = labelled(doc);
    expect([at(before, 50, 50), at(before, 350, 50), at(before, 200, 120)]).toEqual([
      'focus',
      'background-mosaic',
      'cover-000000',
    ]);
    const edits = swapEdits(doc, before, 'blur', strengths);
    if (!edits) throw new Error('nothing to swap');
    const after = labelled(apply(doc, edits));
    // The method there was goes over to the new background.
    expect([at(after, 50, 50), at(after, 350, 50), at(after, 200, 120)]).toEqual([
      'background-mosaic',
      'focus',
      'cover-000000',
    ]);
    expect(after.unmarkedShare()).toBe(0);
  });

  it('swaps focus alone into the method in use, and leaves the unmarked part unmarked', () => {
    const doc = apply(EMPTY_DOC, paintEdits(EMPTY_DOC, focus, brush([100, 100], 40, 0.5), 1));
    const edits = swapEdits(doc, labelled(doc), 'blur', strengths);
    if (!edits) throw new Error('nothing to swap');
    const labels = labelled(apply(doc, edits));
    expect(labels.regions.map((r) => r.id)).toEqual(['background-blur']);
    expect(at(labels, 100, 100)).toBe('background-blur');
    expect(at(labels, 200, 100)).toBe(null);
    const covered = apply(EMPTY_DOC, paintEdits(EMPTY_DOC, black, box(0, 0, 50, 50), 1));
    expect(swapEdits(covered, labelled(covered), 'blur', strengths)).toBe(null);
  });

  it('deletes a region, but no cover', () => {
    let doc = apply(EMPTY_DOC, paintEdits(EMPTY_DOC, blur, box(0, 0, 50, 50), 1));
    doc = apply(doc, paintEdits(doc, black, box(100, 0, 50, 50), 1));
    const edits = removeEdits(doc, 'background-blur');
    expect(edits.reduce(applyEdit, doc).regions.map((r) => r.id)).toEqual(['cover-000000']);
    for (const key of ['cover-000000', '', null, 'focus'])
      expect(removeEdits(doc, key)).toEqual([]);
  });
});
