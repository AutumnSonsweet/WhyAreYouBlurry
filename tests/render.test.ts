import { describe, expect, it } from 'vitest';
import { blurRegion } from '../src/edit/blur.ts';
import { applyEdit, type Edit, type EditDoc, EMPTY_DOC, History } from '../src/edit/document.ts';
import { inpaint } from '../src/edit/inpaint.ts';
import { mosaicRegion } from '../src/edit/mosaic.ts';
import { RegionRenderer } from '../src/edit/render.ts';
import { maskShape } from '../src/edit/shape.ts';
import { smoothRegion } from '../src/edit/smooth.ts';
import { differingRects, type RgbaImage } from '../src/image.ts';
import { resize } from '../src/resize.ts';
import {
  background,
  box,
  brush,
  cover,
  docOf,
  focus,
  random,
  solid,
  syntheticPhoto,
} from './helpers.ts';

const render = (base: RgbaImage, doc: EditDoc, source = base) => {
  const renderer = new RegionRenderer(base, source.width, source.height);
  renderer.update(doc);
  return renderer;
};
const pixel = (image: RgbaImage, x: number, y: number) => [
  ...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 3),
];
const sameAt = (a: RgbaImage, b: RgbaImage, x: number, y: number) =>
  pixel(a, x, y).every((v, c) => v === pixel(b, x, y)[c]);

describe('blurRegion', () => {
  it('leaves a flat image flat and matches a Gaussian on a step edge', () => {
    const flat = blurRegion(solid(40, 40, [90, 120, 30]), { x0: 5, y0: 5, x1: 30, y1: 20 }, 3);
    for (let i = 0; i < flat.length; i += 3) expect([flat[i], flat[i + 1]]).toEqual([90, 120]);
    const step = solid(200, 8, [0, 0, 0]);
    for (let y = 0; y < 8; y++) step.data.fill(255, (y * 200 + 100) * 4, (y * 200 + 200) * 4);
    const sigma = 4;
    const blurred = blurRegion(step, { x0: 60, y0: 2, x1: 140, y1: 4 }, sigma);
    // Blurring a step gives the Gaussian's cumulative distribution.
    const erf = (v: number) => {
      const t = 1 / (1 + 0.3275911 * Math.abs(v));
      const poly =
        t *
        (0.254829592 +
          t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
      return Math.sign(v) * (1 - poly * Math.exp(-v * v));
    };
    for (let x = 60; x < 140; x++) {
      const expected = 255 * 0.5 * (1 + erf((x + 0.5 - 100) / (sigma * Math.SQRT2)));
      expect(Math.abs(blurred[(x - 60) * 3] - expected)).toBeLessThan(6);
    }
  });
});

describe('pixel methods', () => {
  const image = syntheticPhoto(120, 90, 21);
  const whole = { x0: 0, y0: 0, x1: 120, y1: 90 };
  const part = { x0: 37, y0: 29, x1: 71, y1: 53 };
  it.each([
    ['blur', (r: typeof whole) => blurRegion(image, r, 2.5)],
    ['smooth', (r: typeof whole) => smoothRegion(image, r, 4, 400)],
    ['mosaic', (r: typeof whole) => mosaicRegion(image, r, 16)],
  ])('%s gives a pixel the same value whatever rectangle is asked for', (_name, apply) => {
    const all = apply(whole);
    const some = apply(part);
    for (let y = part.y0; y < part.y1; y++) {
      for (let x = part.x0; x < part.x1; x++) {
        for (let c = 0; c < 3; c++) {
          expect(some[((y - part.y0) * 34 + x - part.x0) * 3 + c]).toBe(all[(y * 120 + x) * 3 + c]);
        }
      }
    }
  });

  it('smooths texture away and keeps a strong edge', () => {
    // Left half dark with fine noise, right half light with fine noise.
    const rand = random(4);
    const noisy = solid(64, 32, [0, 0, 0]);
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 64; x++) {
        const v = (x < 32 ? 60 : 190) + (rand() - 0.5) * 16;
        noisy.data.fill(v, (y * 64 + x) * 4, (y * 64 + x) * 4 + 3);
      }
    }
    const out = smoothRegion(noisy, { x0: 0, y0: 0, x1: 64, y1: 32 }, 3, 40 * 40);
    const spread = (x0: number, x1: number) => {
      let min = 255;
      let max = 0;
      for (let y = 8; y < 24; y++) {
        for (let x = x0; x < x1; x++) {
          min = Math.min(min, out[(y * 64 + x) * 3]);
          max = Math.max(max, out[(y * 64 + x) * 3]);
        }
      }
      return max - min;
    };
    expect(spread(4, 26)).toBeLessThan(8); // was 16
    expect(out[(16 * 64 + 30) * 3]).toBeLessThan(90);
    expect(out[(16 * 64 + 33) * 3]).toBeGreaterThan(160);
  });

  it('fills a hole from its rim only, smoothly', () => {
    const left = solid(40, 20, [0, 0, 0]);
    for (let y = 0; y < 20; y++) left.data.fill(200, (y * 40 + 20) * 4, (y * 40 + 40) * 4);
    const hole = new Uint8Array(40 * 20);
    for (let y = 0; y < 20; y++) hole.fill(1, y * 40 + 10, y * 40 + 30);
    const filled = inpaint(left, { x0: 0, y0: 0, x1: 40, y1: 20 }, hole);
    // Whatever was inside the hole, the fill is the same.
    const scrambled = solid(40, 20, [0, 0, 0]);
    scrambled.data.set(left.data);
    for (let y = 0; y < 20; y++) scrambled.data.fill(123, (y * 40 + 10) * 4, (y * 40 + 30) * 4);
    expect(inpaint(scrambled, { x0: 0, y0: 0, x1: 40, y1: 20 }, hole)).toEqual(filled);
    // It goes from dark to light across the hole without a jump.
    const row = Array.from({ length: 20 }, (_, i) => filled[(10 * 40 + 10 + i) * 3]);
    for (let i = 1; i < 20; i++) expect(row[i]).toBeGreaterThanOrEqual(row[i - 1] - 1);
    expect(row[0]).toBeLessThan(60);
    expect(row[19]).toBeGreaterThan(140);
    // Nothing known: mid grey.
    expect(inpaint(left, { x0: 0, y0: 0, x1: 40, y1: 20 }, new Uint8Array(800).fill(1))[0]).toBe(
      128,
    );
  });
});

describe('RegionRenderer', () => {
  const base = syntheticPhoto(160, 120, 30);
  const grainy = syntheticPhoto(320, 240, 31); // the lower part is grain, where a blur shows
  const cell = (weights: Float32Array, cx: number, cy: number, cellsX = 20) =>
    weights[cy * cellsX + cx];

  it('starts as the image itself, with no weights and no owners', () => {
    const renderer = new RegionRenderer(base, 160, 120);
    expect(renderer.update(EMPTY_DOC)).toEqual({ pixels: [], fields: false });
    expect(renderer.pixels.data).toEqual(new Uint8ClampedArray(base.data));
    expect([...renderer.cellWeights(16, 16)].every((w) => w === 1)).toBe(true);
    expect(renderer.owner.every((o) => o === 0)).toBe(true);
  });

  it('raises the weight of focus regions, feathers it, and adds strengths up to full', () => {
    const half = (id: string) => focus(id, brush([40, 40, 100, 40], 12, 0), 0.5);
    const once = render(base, docOf(half('a'))).cellWeights(16, 16);
    const twice = render(base, docOf(half('a'), half('b'))).cellWeights(16, 16);
    const thrice = render(base, docOf(half('a'), half('b'), half('c'))).cellWeights(16, 16);
    expect(cell(once, 8, 5)).toBeCloseTo(4, 1);
    expect(cell(twice, 8, 5)).toBeCloseTo(16);
    expect(cell(thrice, 8, 5)).toBeCloseTo(16);
    expect(cell(twice, 8, 7)).toBeCloseTo(4, 1); // one cell outside: half the emphasis
    expect(cell(twice, 8, 9)).toBe(1);
  });

  it('makes coarse background lighter and leaves its pixels alone', () => {
    const renderer = render(base, docOf(background('sky', 'coarse', box(0, 0, 160, 40), 0.5)));
    expect(renderer.pixels.data).toEqual(new Uint8ClampedArray(base.data));
    const weights = renderer.cellWeights(16, 16);
    expect(cell(weights, 3, 2)).toBeCloseTo(1 / 4);
    expect(cell(weights, 3, 6)).toBe(1);
  });

  it('blurs under a background region, not outside it and not where a focus region is', () => {
    const doc = docOf(
      background('ground', 'blur', box(100, 160, 120, 60)),
      focus('detail', box(150, 180, 20, 20)),
    );
    const renderer = render(grainy, doc);
    let changed = 0;
    for (let y = 0; y < 240; y++) {
      for (let x = 0; x < 320; x++) {
        const same = sameAt(renderer.pixels, grainy, x, y);
        const inside = x >= 100 && x < 220 && y >= 160 && y < 220;
        const kept = x >= 150 && x < 170 && y >= 180 && y < 200;
        if (!inside || kept) expect(same, `${x},${y}`).toBe(true);
        else if (!same) changed++;
      }
    }
    expect(changed).toBeGreaterThan(120 * 60 - 400 - 200);
    const slot = renderer.slotOf('ground');
    expect(renderer.owner[170 * 320 + 110]).toBe(slot);
    expect(renderer.owner[190 * 320 + 160]).toBe(renderer.slotOf('detail'));
  });

  it('lets the later of two background regions decide where they overlap', () => {
    const doc = docOf(
      background('a', 'mosaic', box(0, 0, 160, 120)),
      background('b', 'blur', box(80, 0, 80, 120)),
    );
    const renderer = render(base, doc);
    const mosaic = render(base, docOf(background('a', 'mosaic', box(0, 0, 160, 120))));
    expect(sameAt(renderer.pixels, mosaic.pixels, 20, 60)).toBe(true);
    expect(sameAt(renderer.pixels, mosaic.pixels, 120, 60)).toBe(false);
    expect(renderer.owner[60 * 160 + 120]).toBe(renderer.slotOf('b'));
  });

  it('snaps a mosaic to its squares and leaves each square one colour', () => {
    const renderer = render(grainy, docOf(background('m', 'mosaic', box(37, 41, 100, 90))));
    // The squares are 16 pixels on a 320 wide image: a square half inside is in.
    expect(sameAt(renderer.pixels, grainy, 31, 50)).toBe(true);
    for (let y = 48; y < 64; y++) {
      for (let x = 32; x < 48; x++)
        expect(pixel(renderer.pixels, x, y)).toEqual(pixel(renderer.pixels, 32, 48));
    }
    expect(renderer.flatSlots()[renderer.slotOf('m')]).toBe(1);
  });

  it('covers with a hard edge, over every other region', () => {
    const doc = docOf(
      cover('plate', box(16, 16, 32.5, 16), [255, 0, 0]),
      focus('f', box(0, 0, 160, 120)),
      background('b', 'blur', box(0, 0, 160, 120)),
    );
    const renderer = render(base, doc);
    expect(pixel(renderer.pixels, 20, 20)).toEqual([255, 0, 0]);
    expect(pixel(renderer.pixels, 48, 20)).toEqual([255, 0, 0]); // half covered is covered
    expect(pixel(renderer.pixels, 49, 20)).not.toEqual([255, 0, 0]);
    expect(renderer.owner[20 * 160 + 20]).toBe(renderer.slotOf('plate'));
  });

  it.each([
    ['a solid cover', [0, 0, 0] as [number, number, number]],
    ['a filled-in cover', undefined],
  ])('keeps nothing of what %s hides, also next to a blur and after resampling', (_name, color) => {
    // Two sources that differ only under the cover.
    const a = syntheticPhoto(320, 240, 41);
    const b = syntheticPhoto(320, 240, 41);
    const rand = random(8);
    for (let y = 60; y < 140; y++) {
      for (let x = 90; x < 200; x++)
        b.data.fill(rand() * 255, (y * 320 + x) * 4, (y * 320 + x) * 4 + 3);
    }
    const doc = docOf(
      cover('secret', box(90, 60, 110, 80), color),
      background('around', 'blur', box(40, 20, 240, 180)),
    );
    for (const [width, height] of [
      [320, 240],
      [211, 158],
      [400, 300],
    ]) {
      const shown = (source: RgbaImage) =>
        render(width === 320 ? source : resize(source, width, height), doc, source).pixels.data;
      expect(shown(b), `${width}x${height}`).toEqual(shown(a));
    }
  });

  it('keeps the picture with only the covers filled in, and finds where the rest changes it', () => {
    const plate = cover('plate', box(16, 16, 40, 16), [255, 0, 0]);
    const blur = background('b', 'blur', box(80, 60, 40, 40));
    const doc = docOf(plate, focus('f', box(0, 0, 40, 40)), blur);
    const renderer = render(grainy, doc);
    const filled = renderer.coverFilled();
    expect(filled.data).toEqual(render(grainy, docOf(plate)).pixels.data);
    const rects = differingRects(renderer.pixels, filled, 16);
    const differs = (x: number, y: number) =>
      pixel(renderer.pixels, x, y).join() !== pixel(filled, x, y).join();
    for (let y = 0; y < 240; y++) {
      for (let x = 0; x < 320; x++) {
        const inside = rects.some((r) => x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1);
        if (differs(x, y)) expect(inside, `${x},${y}`).toBe(true);
        if (inside) expect(x >= 80 && x < 120 && y >= 48 && y < 112).toBe(true);
      }
    }
    for (const r of rects) {
      expect(r.y0 % 16).toBe(0);
      const column = (x: number) =>
        Array.from({ length: r.y1 - r.y0 }, (_, i) => differs(x, r.y0 + i)).some(Boolean);
      expect(column(r.x0) && column(r.x1 - 1)).toBe(true);
    }
    expect(differingRects(filled, { ...filled, data: filled.data.slice() }, 16)).toEqual([]);
    // Without the cover the picture under it is the image again.
    renderer.update(docOf(blur));
    expect(renderer.coverFilled().data).toEqual(new Uint8ClampedArray(grainy.data));
  });

  it('applies a document made for the full-size image to a smaller output', () => {
    const small = syntheticPhoto(80, 60, 30);
    const renderer = render(small, docOf(cover('a', box(80, 60, 80, 60), [1, 2, 3])), base);
    expect(pixel(renderer.pixels, 41, 31)).toEqual([1, 2, 3]);
    expect(pixel(renderer.pixels, 79, 59)).toEqual([1, 2, 3]);
    expect(pixel(renderer.pixels, 30, 20)).not.toEqual([1, 2, 3]);
  });

  it('takes a mask from outside as a region, at any size', () => {
    const mask = new Uint8Array(16 * 12);
    for (let y = 0; y < 12; y++) mask.fill(255, y * 16, y * 16 + 8); // left half
    const renderer = render(base, docOf(focus('subject', maskShape(16, 12, mask))));
    const weights = renderer.cellWeights(16, 16);
    expect(cell(weights, 2, 7)).toBeCloseTo(16);
    expect(cell(weights, 17, 7)).toBe(1);
  });

  it('ignores parts outside the image and regions with nothing in them', () => {
    const doc = docOf(
      focus('away', box(500, 500, 40, 40)),
      background('none', 'blur', []),
      cover('edge', box(-50, -50, 60, 60), [9, 9, 9]),
    );
    const renderer = render(base, doc);
    expect(pixel(renderer.pixels, 9, 9)).toEqual([9, 9, 9]);
    expect(sameAt(renderer.pixels, base, 10, 10)).toBe(true);
    expect([...renderer.cellWeights(16, 16)].every((w) => w === 1)).toBe(true);
  });

  it('reaches the same state incrementally, after undo, and from scratch', () => {
    const rand = random(77);
    const shape = () => {
      const pick = rand();
      const x = rand() * 170 - 5;
      const y = rand() * 130 - 5;
      if (pick < 0.5) return brush([x, y, rand() * 160, rand() * 120], 4 + rand() * 20, rand());
      if (pick < 0.8)
        return box(x, y, 1 + rand() * 60, 1 + rand() * 50, rand() < 0.5 ? 'rect' : 'ellipse');
      return { type: 'lasso' as const, points: [x, y, x + 40, y + 5, x + 10, y + 30] };
    };
    const treatments = [
      { kind: 'focus', strength: 0.7 },
      { kind: 'background', method: 'blur', strength: 0.8 },
      { kind: 'background', method: 'smooth', strength: 1 },
      { kind: 'background', method: 'coarse', strength: 0.5 },
      { kind: 'background', method: 'mosaic', strength: 0.6 },
      { kind: 'cover', fill: 'solid', color: [10, 200, 30] },
      { kind: 'cover', fill: 'inpaint' },
    ] as const;
    const edits: Edit[] = [];
    for (let i = 0; i < 24; i++) {
      const id = `r${Math.floor(rand() * 5)}`;
      const pick = rand();
      if (pick < 0.35) {
        const treatment = treatments[Math.floor(rand() * treatments.length)];
        edits.push({
          type: 'put-region',
          region: { id, treatment, parts: [{ shape: shape(), mode: 'add' }] },
        });
      } else if (pick < 0.6) {
        edits.push({
          type: 'add-part',
          id,
          part: { shape: shape(), mode: rand() < 0.8 ? 'add' : 'subtract' },
        });
      } else if (pick < 0.75) {
        edits.push({
          type: 'set-treatment',
          id,
          treatment: treatments[Math.floor(rand() * treatments.length)],
        });
      } else if (pick < 0.9) {
        edits.push({ type: 'erase', shape: shape() });
      } else {
        edits.push({ type: 'remove-region', id });
      }
    }
    const history = new History();
    const live = new RegionRenderer(base, 160, 120);
    const check = (step: string) => {
      const fresh = render(base, history.current);
      expect(live.pixels.data, step).toEqual(fresh.pixels.data);
      expect(live.cellWeights(16, 16), step).toEqual(fresh.cellWeights(16, 16));
      const ids = (r: RegionRenderer) =>
        Array.from(r.owner, (slot) => r.regionAt(slot)?.id ?? null);
      expect(ids(live), step).toEqual(ids(fresh));
    };
    edits.forEach((edit, i) => {
      live.update(history.push(edit));
      check(`edit ${i}`);
    });
    for (let i = 0; i < 12; i++) {
      live.update(history.undo());
      check(`undo ${i}`);
    }
    for (let i = 0; i < 6; i++) {
      live.update(history.redo());
      check(`redo ${i}`);
    }
    live.update(EMPTY_DOC);
    expect(live.pixels.data).toEqual(new Uint8ClampedArray(base.data));
  });

  it('reports only cells that changed', () => {
    const renderer = new RegionRenderer(base, 160, 120);
    const doc = docOf(focus('f', box(10, 10, 5, 5)));
    expect(renderer.update(doc).pixels).toEqual([{ x0: 8, y0: 8, x1: 16, y1: 16 }]);
    const more = applyEdit(doc, {
      type: 'put-region',
      region: cover('c', box(100, 100, 4, 4), [0, 0, 0]),
    });
    expect(renderer.update(more).pixels).toEqual([{ x0: 96, y0: 96, x1: 104, y1: 104 }]);
    expect(renderer.update(more)).toEqual({ pixels: [], fields: false });
  });
});
