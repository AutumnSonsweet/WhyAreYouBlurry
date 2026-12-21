import { describe, expect, it } from 'vitest';
import { fromBase64, toBase64 } from '../src/edit/base64.ts';
import { OWNED } from '../src/edit/claim.ts';
import {
  applyEdit,
  checkDoc,
  type Edit,
  EMPTY_DOC,
  History,
  MAX_REGIONS,
  parseDoc,
} from '../src/edit/document.ts';
import {
  boundsOf,
  coverage,
  MAX_SHAPE_POINTS,
  maskShape,
  parseShape,
  type Shape,
} from '../src/edit/shape.ts';
import type { Rect } from '../src/image.ts';
import { background, box, brush, cover, docOf, focus, random } from './helpers.ts';

const UNIT = { x: 1, y: 1 };
const FRAME = { width: 160, height: 120 };
const WHOLE: Rect = { x0: 0, y0: 0, x1: 160, y1: 120 };
const paint = (shape: Shape, rect = WHOLE, scale = UNIT, image = FRAME) =>
  coverage(shape, scale, rect, image);
const at = (cover: Uint8Array, x: number, y: number, rect = WHOLE) =>
  cover[(y - rect.y0) * (rect.x1 - rect.x0) + x - rect.x0];
const lasso = (...points: number[]): Shape => ({ type: 'lasso', points });

describe('History', () => {
  const face = focus('face', brush([10, 10, 50, 40]));
  const sky = background('sky', 'blur', box(0, 0, 160, 30));
  const edits: Edit[] = [
    { type: 'put-region', region: face },
    { type: 'put-region', region: sky },
    { type: 'add-part', id: 'face', part: { shape: box(60, 60, 20, 20, 'ellipse'), mode: 'add' } },
    {
      type: 'set-treatment',
      id: 'sky',
      treatment: { kind: 'background', method: 'mosaic', strength: 0.5 },
    },
    { type: 'erase', shape: brush([20, 20], 8) },
    { type: 'put-region', region: cover('plate', box(100, 90, 40, 20), [0, 0, 0]) },
    { type: 'remove-region', id: 'sky' },
  ];

  it('undoes and redoes step by step', () => {
    const history = new History();
    const docs = [history.current, ...edits.map((e) => history.push(e))];
    expect(docs[7].regions.map((r) => r.id)).toEqual(['face', 'plate']);
    expect(docs[5].regions[0].parts.map((p) => p.mode)).toEqual(['add', 'add', 'subtract']);
    expect(docs[5].regions[1].treatment).toEqual({
      kind: 'background',
      method: 'mosaic',
      strength: 0.5,
    });
    for (let i = 6; i >= 0; i--) expect(history.undo()).toEqual(docs[i]);
    expect(history.canUndo).toBe(false);
    expect(history.undo()).toBe(EMPTY_DOC);
    for (let i = 1; i <= 7; i++) expect(history.redo()).toEqual(docs[i]);
    expect(history.canRedo).toBe(false);
  });

  it('drops the redo tail on a new edit', () => {
    const history = new History();
    for (const e of edits) history.push(e);
    history.undo();
    history.undo();
    history.push({ type: 'put-region', region: focus('eye', brush([1, 1])) });
    expect(history.canRedo).toBe(false);
    expect(history.current.regions.map((r) => r.id)).toEqual(['face', 'sky', 'eye']);
  });

  it('keeps untouched regions as the same objects across undo and redo', () => {
    const history = new History();
    history.push(edits[0]);
    history.push(edits[1]);
    const first = history.current.regions[0];
    history.push({ type: 'remove-region', id: 'sky' });
    history.undo();
    history.redo();
    expect(history.current.regions[0]).toBe(first);
  });

  it('replaces a region where it is when it is put again', () => {
    const moved = { ...face, parts: [{ shape: brush([90, 90]), mode: 'add' as const }] };
    const doc = [edits[0], edits[1], { type: 'put-region' as const, region: moved }].reduce(
      applyEdit,
      EMPTY_DOC,
    );
    expect(doc.regions).toEqual([moved, sky]);
  });

  it('erases only from regions the eraser can reach, and leaves the others as they are', () => {
    const doc = docOf(face, sky);
    const erased = applyEdit(doc, { type: 'erase', shape: brush([20, 100], 5) });
    expect(erased).toBe(doc);
    const reached = applyEdit(doc, { type: 'erase', shape: brush([30, 25], 5) });
    expect(reached.regions[0].parts.length).toBe(2);
    expect(reached.regions[1].parts.length).toBe(2);
    const one = applyEdit(doc, { type: 'erase', shape: brush([150, 5], 3) });
    expect(one.regions[0]).toBe(face);
    expect(one.regions[1].parts.at(-1)?.mode).toBe('subtract');
  });

  it('changes nothing for an edit that names a region it does not have', () => {
    const doc = docOf(face);
    expect(applyEdit(doc, { type: 'remove-region', id: 'x' })).toBe(doc);
    expect(applyEdit(doc, { type: 'set-treatment', id: 'x', treatment: sky.treatment })).toBe(doc);
    expect(
      applyEdit(doc, { type: 'add-part', id: 'x', part: { shape: brush([1, 1]), mode: 'add' } }),
    ).toBe(doc);
  });

  it('survives JSON, including the undone part and a mask', () => {
    const history = new History();
    for (const e of edits) history.push(e);
    const bytes = Uint8Array.from({ length: 12 }, (_, i) => i * 20);
    history.push({ type: 'put-region', region: focus('subject', maskShape(4, 3, bytes)) });
    history.undo();
    const restored = History.fromJSON(JSON.parse(JSON.stringify(history)));
    expect(restored.current).toEqual(history.current);
    expect(restored.redo()).toEqual(history.redo());
    expect(restored.canRedo).toBe(false);
    const again = JSON.stringify(restored);
    expect(again).toBe(JSON.stringify(history));
  });

  it('hands out a copy of its edits', () => {
    const history = new History();
    for (const e of edits) history.push(e);
    const saved = history.toJSON();
    saved.edits.length = 0;
    saved.edits.push({ type: 'remove-region', id: 'x' });
    expect(history.toJSON().edits).toEqual(edits);
    expect(history.undo().regions.length).toBe(3);
  });

  it.each([
    [null],
    [{ edits: 'no', applied: 0 }],
    [{ edits: [], applied: 1 }],
    [{ edits: [{ type: 'paint' }], applied: 0 }],
    [{ edits: [{ type: 'remove-region' }], applied: 1 }],
    [{ edits: [{ type: 'erase', shape: { type: 'brush', points: [1] } }], applied: 1 }],
    [{ edits: [{ type: 'put-region', region: { id: 'a', parts: [] } }], applied: 1 }],
  ])('rejects malformed history %j', (json) => {
    expect(() => History.fromJSON(json)).toThrow(TypeError);
  });
});

describe('parseDoc', () => {
  const doc = docOf(
    focus('a', [brush([1, 2, 3, 4], 5, 0.25), lasso(0, 0, 10, 0, 5, 8)], 0.5),
    background('b', 'smooth', box(1, 2, 3, 4, 'ellipse'), 0.75),
    cover('c', box(0, 0, 5, 5), [1, 2, 3]),
    cover('d', maskShape(2, 2, Uint8Array.of(0, 255, 255, 0))),
    { id: 'empty', treatment: { kind: 'focus', strength: 1 }, parts: [] },
  );

  it('round-trips a document', () => {
    expect(parseDoc(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
    expect(() => checkDoc(doc)).not.toThrow();
  });

  const region = (change: object) => ({ regions: [{ ...doc.regions[0], ...change }] });
  const shape = (value: object) => region({ parts: [{ mode: 'add', shape: value }] });
  it.each([
    ['no regions', {}],
    ['regions not an array', { regions: 1 }],
    ['a region without an id', region({ id: 7 })],
    ['a repeated id', { regions: [doc.regions[0], doc.regions[0]] }],
    ['parts not an array', region({ parts: null })],
    ['an unknown part mode', region({ parts: [{ shape: brush([1, 1]), mode: 'xor' }] })],
    ['an unknown treatment', region({ treatment: { kind: 'sharpen' } })],
    ['a strength above 1', region({ treatment: { kind: 'focus', strength: 1.5 } })],
    ['an unknown method', region({ treatment: { kind: 'background', method: 'x', strength: 1 } })],
    ['an unknown fill', region({ treatment: { kind: 'cover', fill: 'x' } })],
    [
      'a colour out of range',
      region({ treatment: { kind: 'cover', fill: 'solid', color: [0, 0, 256] } }),
    ],
    ['an unknown shape', shape({ type: 'star' })],
    [
      'an odd number of coordinates',
      shape({ type: 'brush', points: [1, 2, 3], radius: 1, softness: 0 }),
    ],
    [
      'a point that is not a number',
      shape({ type: 'brush', points: [1, null], radius: 1, softness: 0 }),
    ],
    [
      'an infinite coordinate',
      shape({ type: 'brush', points: [1, Infinity], radius: 1, softness: 0 }),
    ],
    ['a radius of zero', shape({ type: 'brush', points: [1, 2], radius: 0, softness: 0 })],
    ['a softness above 1', shape({ type: 'brush', points: [1, 2], radius: 1, softness: 2 })],
    ['a box without a size', shape({ type: 'rect', x: 0, y: 0, width: 0, height: 4 })],
    ['an outline of two points', shape({ type: 'lasso', points: [0, 0, 1, 1] })],
    ['a mask whose data is too short', shape({ type: 'mask', width: 2, height: 2, data: 'AAA=' })],
    ['a mask that is not base64', shape({ type: 'mask', width: 1, height: 3, data: '!!!!' })],
    ['a mask without a size', shape({ type: 'mask', width: 0, height: 0, data: '' })],
    ['a mask too large', shape({ type: 'mask', width: 5000, height: 5000, data: '' })],
  ])('rejects %s', (_name, value) => {
    expect(() => parseDoc(value)).toThrow(TypeError);
    expect(() => checkDoc(value as never)).toThrow(TypeError);
  });

  it('takes shapes of up to MAX_SHAPE_POINTS points and documents of up to MAX_REGIONS regions', () => {
    const points = (n: number) => Array.from({ length: n * 2 }, (_, i) => i);
    expect(() => parseShape(brush(points(MAX_SHAPE_POINTS)))).not.toThrow();
    expect(() => parseShape(brush(points(MAX_SHAPE_POINTS + 1)))).toThrow('too many points');
    expect(() => parseShape(lasso(...points(MAX_SHAPE_POINTS + 1)))).toThrow('too many points');
    const many = (n: number) =>
      docOf(...Array.from({ length: n }, (_, i) => focus(`r${i}`, brush([i, i]))));
    expect(() => parseDoc(many(MAX_REGIONS))).not.toThrow();
    expect(() => parseDoc(many(MAX_REGIONS + 1))).toThrow('too many regions');
  });
});

describe('base64', () => {
  it('round-trips bytes of every length', () => {
    const rand = random(3);
    for (const length of [0, 1, 2, 3, 4, 5, 255, 24_577, 100_000]) {
      const bytes = Uint8Array.from({ length }, () => rand() * 256);
      const text = toBase64(bytes);
      expect(text).toBe(Buffer.from(bytes).toString('base64'));
      expect(fromBase64(text)).toEqual(bytes);
    }
  });

  it.each(['A', 'AA=', 'A===', '====', 'AA=A', 'AAAé', 'AA A'])('refuses %j', (text) => {
    expect(fromBase64(text)).toBeNull();
  });
});

describe('shapes', () => {
  it('marks a brush out to its radius, with the soft edge across it', () => {
    // Radius 10, a fade 5 wide: full out to 7.5 from the line, half at 10, nothing from 12.5.
    const cover = paint(brush([40, 30, 100, 30], 10, 0.5));
    expect(at(cover, 70, 30)).toBe(255);
    expect(at(cover, 70, 36)).toBe(255); // 6.5 from the line
    expect(at(cover, 70, 39)).toBeGreaterThanOrEqual(OWNED); // 9.5: inside the outline
    expect(at(cover, 70, 40)).toBeLessThan(OWNED); // 10.5: outside it
    expect(at(cover, 70, 40)).toBeGreaterThan(0);
    expect(at(cover, 70, 42)).toBe(0); // 12.5
    expect(at(cover, 31, 30)).toBeGreaterThanOrEqual(OWNED); // round cap, 8.5 from the end
    expect(at(cover, 27, 30)).toBe(0);
    expect(boundsOf(brush([40, 30, 100, 30], 10))).toEqual({ x0: 27, y0: 17, x1: 113, y1: 43 });
  });

  it('counts every pixel inside the outline of a brush as marked, and none outside', () => {
    const rand = random(7);
    for (let n = 0; n < 60; n++) {
      const radius = 0.5 + rand() ** 2 * 30;
      const softness = n % 5 === 0 ? 0 : n % 5 === 1 ? 1 : rand();
      const scale = n % 3 === 0 ? { x: 0.37, y: 0.37 } : UNIT;
      const points = Array.from({ length: 2 + 2 * Math.floor(rand() * 3) }, (_, i) =>
        i % 2 ? 10 + rand() * 100 : 10 + rand() * 140,
      );
      const cover = paint(brush(points, radius, softness), WHOLE, scale);
      const r = Math.max(0.5, radius * scale.x);
      const fade = Math.max(1, r * softness);
      for (let y = 0; y < 120; y++) {
        for (let x = 0; x < 160; x++) {
          let d = Infinity;
          for (let i = 0; i + 1 < points.length; i += 2) {
            const ax = points[i] * scale.x;
            const ay = points[i + 1] * scale.y;
            const bx = (points[i + 2] ?? points[i]) * scale.x;
            const by = (points[i + 3] ?? points[i + 1]) * scale.y;
            const l = (bx - ax) ** 2 + (by - ay) ** 2;
            const px = x + 0.5 - ax;
            const py = y + 0.5 - ay;
            const t = l ? Math.max(0, Math.min(1, (px * (bx - ax) + py * (by - ay)) / l)) : 0;
            d = Math.min(d, Math.hypot(px - t * (bx - ax), py - t * (by - ay)));
          }
          const value = at(cover, x, y);
          const where = { n, radius, softness, x, y, d, value };
          if (d <= r - 0.02) expect(value >= OWNED, JSON.stringify(where)).toBe(true);
          if (d >= r + 0.02) expect(value < OWNED, JSON.stringify(where)).toBe(true);
          if (d <= r - fade / 2 - 0.01) expect(value, JSON.stringify(where)).toBe(255);
          if (d >= r + fade / 2 + 0.01) expect(value, JSON.stringify(where)).toBe(0);
        }
      }
    }
  });

  it('scales a brush with the output size', () => {
    const half = { x: 0.5, y: 0.5 };
    const rect = { x0: 0, y0: 0, x1: 80, y1: 60 };
    const cover = paint(brush([40, 30, 100, 30], 10, 0), rect, half, { width: 80, height: 60 });
    expect(at(cover, 35, 15, rect)).toBe(255);
    expect(at(cover, 35, 21, rect)).toBe(0);
  });

  it('paints a stroke of many far-flung segments as the union of its segments', () => {
    const rand = random(12);
    const points = Array.from({ length: 80 }, (_, i) => rand() * (i % 2 ? 140 : 200) - 10);
    const stroke = brush(points, 7, 0.6);
    const whole = paint(stroke);
    const expected = new Uint8Array(whole.length);
    for (let i = 0; i + 3 < points.length; i += 2) {
      const segment = paint(brush(points.slice(i, i + 4), 7, 0.6));
      for (let p = 0; p < expected.length; p++) expected[p] = Math.max(expected[p], segment[p]);
    }
    expect(whole).toEqual(expected);
    // Against the definition, for one segment: distance from the pixel centre to the segment.
    const [ax, ay, bx, by] = points;
    const one = paint(brush([ax, ay, bx, by], 7, 0));
    for (let y = 0; y < 120; y++) {
      for (let x = 0; x < 160; x++) {
        const t = Math.max(
          0,
          Math.min(
            1,
            ((x + 0.5 - ax) * (bx - ax) + (y + 0.5 - ay) * (by - ay)) /
              ((bx - ax) ** 2 + (by - ay) ** 2),
          ),
        );
        const d = Math.hypot(x + 0.5 - ax - t * (bx - ax), y + 0.5 - ay - t * (by - ay));
        // A hard brush: a pixel wide edge across the radius.
        if (d < 6.49) expect(at(one, x, y)).toBe(255);
        if (d > 7.51) expect(at(one, x, y)).toBe(0);
      }
    }
  });

  it('covers a rectangle and an ellipse, partly at fractional edges', () => {
    const rect = paint(box(16, 16, 32.5, 16));
    expect(at(rect, 20, 20)).toBe(255);
    expect(at(rect, 47, 31)).toBe(255);
    expect(at(rect, 48, 20)).toBe(128); // half covered
    expect(at(rect, 49, 20)).toBe(0);
    expect(at(rect, 20, 32)).toBe(0);
    const ellipse = paint(box(100, 50, 40, 30, 'ellipse'));
    expect(at(ellipse, 120, 65)).toBe(255);
    expect(at(ellipse, 101, 51)).toBe(0); // corner of the box
    let area = 0;
    for (const v of ellipse) area += v / 255;
    expect(area).toBeCloseTo(Math.PI * 20 * 15, -1);
  });

  it('fills a lasso by the even-odd rule', () => {
    const square = paint(lasso(10.5, 10, 50, 10, 50, 40, 10.5, 40));
    expect(square).toEqual(paint(box(10.5, 10, 39.5, 30)));
    const triangle = paint(lasso(20, 20, 120, 20, 20, 100));
    let area = 0;
    for (const v of triangle) area += v / 255;
    expect(area).toBeCloseTo(4000, -1);
    expect(at(triangle, 30, 30)).toBe(255);
    expect(at(triangle, 110, 90)).toBe(0);
    // A bow tie crosses itself; a square wound twice cancels itself out.
    const bow = paint(lasso(10, 10, 110, 90, 110, 10, 10, 90));
    expect(at(bow, 20, 50)).toBe(255);
    expect(at(bow, 100, 50)).toBe(255);
    expect(at(bow, 60, 20)).toBe(0);
    const twice = paint(lasso(10, 10, 50, 10, 50, 40, 10, 40, 10, 10, 50, 10, 50, 40, 10, 40));
    expect(twice.every((v) => v === 0)).toBe(true);
  });

  it('stretches a mask of any size over the image', () => {
    const all = paint(maskShape(1, 1, Uint8Array.of(255)));
    expect(all.every((v) => v === 255)).toBe(true);
    // Left half out, right half in, at a tenth of the size and the wrong proportions.
    const small = new Uint8Array(16 * 16);
    for (let y = 0; y < 16; y++) small.fill(255, y * 16 + 8, y * 16 + 16);
    const halves = paint(maskShape(16, 16, small));
    expect(at(halves, 70, 60)).toBe(0);
    expect(at(halves, 90, 60)).toBe(255);
    expect(at(halves, 79, 60)).toBeGreaterThan(0);
    expect(at(halves, 80, 60)).toBeLessThan(255);
    // A mask larger than the image is averaged down, not sampled.
    const fine = new Uint8Array(640 * 480);
    for (let i = 0; i < fine.length; i++) fine[i] = (i + Math.floor(i / 640)) % 2 ? 255 : 0;
    const grey = paint(maskShape(640, 480, fine));
    expect(at(grey, 50, 50)).toBeGreaterThan(110);
    expect(at(grey, 50, 50)).toBeLessThan(145);
    expect(boundsOf(maskShape(1, 1, Uint8Array.of(1))).x1).toBe(Infinity);
  });

  it('gives a pixel the same coverage whatever rectangle is asked for', () => {
    const rand = random(21);
    const mask = Uint8Array.from({ length: 30 * 20 }, () => rand() * 256);
    const shapes = [
      brush([20, 20, 140, 100, 30, 90], 9, 0.7),
      box(30.3, 20.6, 77.7, 55.5),
      box(30.3, 20.6, 77.7, 55.5, 'ellipse'),
      lasso(15.2, 8.1, 150.7, 30.3, 99.9, 110.4, 60, 50.5, 20.1, 115),
      maskShape(30, 20, mask),
    ];
    const part = { x0: 37, y0: 23, x1: 121, y1: 97 };
    for (const shape of shapes) {
      const whole = paint(shape);
      const piece = paint(shape, part);
      for (let y = part.y0; y < part.y1; y++) {
        for (let x = part.x0; x < part.x1; x++) {
          if (at(piece, x, y, part) !== at(whole, x, y)) throw new Error(`${shape.type} ${x},${y}`);
        }
      }
    }
  });
});
