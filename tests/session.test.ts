import { describe, expect, it, vi } from 'vitest';
import { decodeJpeg } from '../src/cli/decode.ts';
import {
  applyEdit,
  type Edit,
  type EditDoc,
  EMPTY_DOC,
  History,
  type Region,
} from '../src/edit/document.ts';
import { maskShape } from '../src/edit/shape.ts';
import { JpegCodec } from '../src/jpeg/codec.ts';
import { blockiness, psnr, toLuma } from '../src/metrics.ts';
import { BLOCKINESS_LIMIT, openSession, type Session, sizeLadder } from '../src/session.ts';
import { finish } from '../src/steps.ts';
import {
  background,
  box,
  brush,
  correlation,
  cover,
  focus,
  lineArt,
  maxDifference,
  random,
  solid,
  syntheticPhoto,
  twoTone,
} from './helpers.ts';

const put = (region: Region): Edit => ({ type: 'put-region', region });

// What the product promises for limits this small: no more than 200 bytes left unused.
const UNUSED_AT_MOST = 200;

const open = (...args: Parameters<typeof openSession>) => {
  const opened = openSession(...args);
  if (!opened.ok) throw new Error(opened.reason);
  return opened;
};

describe('openSession', () => {
  const photo = syntheticPhoto(640, 480, 51);

  it('keeps the full size when the limit allows and shrinks when it does not', () => {
    const roomy = open(photo, { budgetBytes: 60_000 });
    expect([roomy.session.width, roomy.session.height]).toEqual([640, 480]);
    expect(roomy.first.strained).toBe(false);
    const tight = open(photo, { budgetBytes: 6_000 });
    expect(tight.session.width).toBeLessThan(640);
    expect(tight.session.width / tight.session.height).toBeCloseTo(4 / 3, 1);
    expect(tight.first.bytes.length).toBeLessThanOrEqual(6_000);
    expect(tight.first.strained).toBe(false);
    // The size picked is the largest one that is not strained.
    const ladder = sizeLadder(photo);
    const at = ladder.findIndex((s) => s.width === tight.session.width);
    expect(at).toBeGreaterThan(0);
    const larger = open(photo, { budgetBytes: 6_000, size: ladder[at - 1] });
    expect(larger.first.strained).toBe(true);
  });

  it('honours a fixed size and says when the limit is tight for it', () => {
    const fixed = open(photo, { budgetBytes: 4_000, size: { width: 413, height: 531 } });
    expect([fixed.first.width, fixed.first.height]).toEqual([413, 531]);
    expect(fixed.first.bytes.length).toBeLessThanOrEqual(4_000);
    expect(fixed.first.strained).toBe(true);
  });

  it('reports the smallest possible file when nothing fits', () => {
    const fixed = openSession(photo, { budgetBytes: 900, size: { width: 640, height: 480 } });
    expect(fixed).toMatchObject({ ok: false, reason: 'below-minimum', width: 640, height: 480 });
    if (!fixed.ok && fixed.reason === 'below-minimum') expect(fixed.minBytes).toBeGreaterThan(900);
    const auto = openSession(photo, { budgetBytes: 200 });
    expect(auto).toMatchObject({ ok: false, reason: 'below-minimum' });
    if (!auto.ok && auto.reason === 'below-minimum') {
      expect(Math.max(auto.width, auto.height)).toBeLessThan(120); // the smallest size it tries
      expect(auto.minBytes).toBeGreaterThan(200);
    }
  });

  it.each([
    [768, 512],
    [1536, 1024],
    [3072, 2048],
    [384, 256],
    [1600, 1200],
  ])('tries sizes down to a longer side of 96 pixels (%dx%d)', (width, height) => {
    const ladder = sizeLadder({ width, height });
    expect(ladder[0]).toEqual({ width, height });
    const last = ladder.at(-1) as { width: number; height: number };
    expect(Math.max(last.width, last.height)).toBeGreaterThanOrEqual(96);
    // The next step would round below 96.
    expect(Math.round(Math.max(width, height) * 2 ** (-ladder.length / 4))).toBeLessThan(96);
  });

  it.each([0, -1, Number.NaN, Infinity])('rejects a limit of %s', (budgetBytes) => {
    expect(openSession(photo, { budgetBytes })).toEqual({ ok: false, reason: 'invalid-budget' });
  });

  it.each([
    [{ width: 0, height: 10 }],
    [{ width: 10.5, height: 10 }],
    [{ width: 70000, height: 10 }],
    [{ width: 65501, height: 1 }],
    [{ width: 5000, height: 5000 }],
  ])('rejects the size %j', (size) => {
    expect(openSession(photo, { budgetBytes: 9000, size })).toEqual({
      ok: false,
      reason: 'invalid-size',
    });
  });

  it('writes a side as long as JPEG decoders open, and no longer', async () => {
    const strip = syntheticPhoto(65500, 2, 3);
    const { first } = open(strip, { budgetBytes: 60_000 });
    const decoded = await decodeJpeg(first.bytes);
    expect([decoded.width, decoded.height]).toEqual([65500, 2]);
  });

  it('handles a one-pixel image and a flat one', async () => {
    const dot = open(solid(1, 1, [200, 30, 90]), { budgetBytes: 5000 });
    expect(dot.first.saturated).toBe(true);
    const decoded = await decodeJpeg(dot.first.bytes);
    expect(maxDifference(decoded, solid(1, 1, [200, 30, 90]))).toBeLessThanOrEqual(3);
    // Every block costs at least two bits, so even a blank image has a smallest file: 3000x2000
    // has 23 500 groups of six blocks, 35 kB.
    const flat = open(solid(3000, 2000, [255, 255, 255]), { budgetBytes: 60_000 });
    expect([flat.session.width, flat.session.height]).toEqual([3000, 2000]);
    expect(flat.first.saturated).toBe(true);
    const tight = open(solid(3000, 2000, [255, 255, 255]), { budgetBytes: 20_000 });
    expect(tight.session.width).toBeLessThan(3000);
    expect(tight.first.bytes.length).toBeLessThanOrEqual(20_000);
  });

  it('throws on what only a caller can get wrong', () => {
    const tiny = solid(16, 16, [1, 2, 3]);
    const throws = (source: typeof tiny, options: Partial<Parameters<typeof openSession>[1]>) =>
      expect(() => openSession(source, { budgetBytes: 5000, ...options })).toThrow(RangeError);
    throws({ width: 0, height: 0, data: new Uint8ClampedArray(0) }, {});
    throws({ width: 4, height: 4, data: new Uint8ClampedArray(10) }, {});
    throws(tiny, { tuning: { scales: [] } });
    throws(tiny, { tuning: { scales: [Number.NaN] } });
    throws(tiny, { tuning: { tierCount: 1 } });
    throws(tiny, { tuning: { maxTierSets: 0 } });
    throws(tiny, { focusWeight: Number.NaN });
    throws(tiny, { focusWeight: 0.5 });
    throws(tiny, { coarseWeight: -2 });
    throws(tiny, { slackBytes: Number.NaN });
  });

  it('refuses a document that is not one, and carries on as before', () => {
    const { session, first } = open(photo, { budgetBytes: 20_000 });
    for (const bad of [null, {}, { regions: [{ id: 1 }] }, { strokes: [], stickers: [] }]) {
      expect(() => session.encode(bad as never)).toThrow(TypeError);
    }
    const again = session.encode(EMPTY_DOC);
    if (!again.ok) throw new Error(again.reason);
    expect(again.bytes.length).toBeLessThanOrEqual(20_000);
    expect(Math.abs(again.bytes.length - first.bytes.length)).toBeLessThan(UNUSED_AT_MOST);
  });

  it('does not modify the source', () => {
    const copy = new Uint8ClampedArray(photo.data);
    const { session } = open(photo, { budgetBytes: 30_000 });
    session.encode(applyEdit(EMPTY_DOC, put(cover('a', box(0, 0, 300, 300), [0, 0, 0]))));
    expect(photo.data).toEqual(copy);
  });
});

describe('a result that leaves the limit unused', () => {
  const quality = (session: Session) => psnr(toLuma(session.edited()), toLuma(session.preview()));

  // Line art and two-tone pictures are where a coarse table can look best by accident.
  it.each([
    ['line art', lineArt(200, 150, 3)],
    ['two-tone', twoTone(120, 96, 4)],
    ['a photo', syntheticPhoto(160, 120, 7)],
  ])(
    'is saturated, and ten times the limit gives nothing better that fits (%s)',
    (_name, image) => {
      const size = { width: image.width, height: image.height };
      const top = open(image, { budgetBytes: 10_000_000, size }).first.bytes.length;
      let saturated = 0;
      for (let i = 0; i < 8; i++) {
        const budgetBytes = Math.round(top * (0.4 + i * 0.12));
        const opened = openSession(image, { budgetBytes, size });
        if (!opened.ok) continue;
        const { first, session } = opened;
        const unused = budgetBytes - first.bytes.length;
        if (!first.saturated) {
          expect(unused).toBeLessThanOrEqual(Math.max(UNUSED_AT_MOST, budgetBytes * 0.01));
          continue;
        }
        saturated++;
        const more = open(image, { budgetBytes: budgetBytes * 10, size });
        if (more.first.bytes.length <= budgetBytes)
          expect(quality(more.session)).toBeLessThanOrEqual(quality(session) + 0.5);
      }
      expect(saturated).toBeGreaterThan(0);
    },
  );
});

describe('Session.encode', () => {
  const photo = syntheticPhoto(480, 360, 52);
  const face = { x0: 160, y0: 120, x1: 280, y1: 220 };
  const mask = new Uint8Array(480 * 360);
  for (let y = face.y0; y < face.y1; y++) mask.fill(1, y * 480 + face.x0, y * 480 + face.x1);
  const clearFace = put(focus('face', brush([180, 170, 260, 170], 55, 0.2)));
  const source = toLuma(photo);

  it('makes the brushed region better at the same size, paid for by the rest', () => {
    const { session, first } = open(photo, {
      budgetBytes: 14_000,
      size: { width: 480, height: 360 },
    });
    const before = toLuma(session.preview());
    const result = session.encode(applyEdit(EMPTY_DOC, clearFace));
    if (!result.ok) throw new Error(result.reason);
    const after = toLuma(session.preview());
    expect(result.bytes.length).toBeLessThanOrEqual(14_000);
    expect(Math.abs(result.bytes.length - first.bytes.length)).toBeLessThan(UNUSED_AT_MOST);
    expect(psnr(source, after, mask)).toBeGreaterThan(psnr(source, before, mask) + 2);
    const rest = mask.map((v) => 1 - v);
    expect(psnr(source, after, rest)).toBeLessThan(psnr(source, before, rest));
  });

  it('frees bytes with a background region or a cover, which the rest of the image then uses', () => {
    const { session } = open(photo, { budgetBytes: 14_000, size: { width: 480, height: 360 } });
    const top = new Uint8Array(480 * 360).fill(1, 0, 480 * 200);
    const before = psnr(source, toLuma(session.preview()), top);
    // The bottom of the test image is grain: the most expensive part.
    const blurBottom = put(background('ground', 'blur', brush([0, 310, 480, 310], 50, 0.1)));
    const blurred = session.encode(applyEdit(EMPTY_DOC, blurBottom));
    expect(blurred.ok).toBe(true);
    expect(psnr(source, toLuma(session.preview()), top)).toBeGreaterThan(before + 0.5);
    const covered = session.encode(
      applyEdit(EMPTY_DOC, put(cover('a', box(0, 256, 480, 104), [40, 40, 40]))),
    );
    expect(covered.ok).toBe(true);
    expect(psnr(source, toLuma(session.preview()), top)).toBeGreaterThan(before + 0.5);
  });

  it('gives the same file for a document however it was reached', () => {
    const edits: Edit[] = [
      clearFace,
      put(background('ground', 'blur', brush([20, 300, 400, 330], 30, 0.5), 0.8)),
      put(cover('a', box(300, 40, 120, 80, 'ellipse'), [250, 220, 0])),
      put(focus('spot', brush([100, 310], 25, 0.3), 0.6)),
      put(background('sky', 'coarse', box(0, 0, 480, 60))),
      { type: 'erase', shape: brush([200, 170], 20) },
    ];
    const options = { budgetBytes: 16_000, size: { width: 480, height: 360 } };
    const opened = open(photo, options);
    const live = opened.session;
    const history = new History();
    const files: Uint8Array[] = [opened.first.bytes];
    for (const edit of edits) {
      const result = live.encode(history.push(edit));
      if (!result.ok) throw new Error(result.reason);
      files.push(result.bytes);
    }
    const bytesOf = (result: ReturnType<Session['encode']>) => {
      if (!result.ok) throw new Error(result.reason);
      return result.bytes;
    };
    // Undo all the way and redo, through the same session: the same files, without encoding.
    for (let i = edits.length - 1; i >= 0; i--) {
      const result = live.encode(history.undo());
      expect(bytesOf(result), `undo to ${i}`).toEqual(files[i]);
    }
    for (let i = 1; i <= edits.length; i++) {
      expect(bytesOf(live.encode(history.redo())), `redo to ${i}`).toEqual(files[i]);
    }
    // A fresh session, the document read back from JSON, each step on its own.
    const saved = JSON.parse(JSON.stringify(history));
    for (let i = 0; i <= edits.length; i++) {
      const fresh = open(photo, options).session;
      const replayed = History.fromJSON({ ...saved, applied: i });
      expect(bytesOf(fresh.encode(replayed.current)), `fresh at ${i}`).toEqual(files[i]);
    }
    // More documents than the session keeps results for, then the first ones again.
    const fresh = open(photo, options).session;
    for (let i = 0; i < 12; i++) {
      fresh.encode(applyEdit(EMPTY_DOC, put(focus(`f${i}`, box(i * 30, 10, 40, 40)))));
    }
    const replayed = History.fromJSON({ ...saved, applied: 3 });
    expect(bytesOf(fresh.encode(replayed.current))).toEqual(files[3]);
    // A region that changes nothing gives the file of the unedited picture.
    const nothing = applyEdit(EMPTY_DOC, put(focus('away', box(900, 900, 10, 10))));
    expect(bytesOf(fresh.encode(nothing))).toEqual(files[0]);
  });

  // The larger picture has enough MCUs for sketches to look at a sample of them only.
  it.each([
    ['', photo],
    [' (sketches on a sample)', syntheticPhoto(720, 540, 53)],
  ])(
    'gives the same files with work done ahead between edits, all of it or some%s',
    (_, picture) => {
      const edits: Edit[] = [
        put(focus('face', brush([100, 120, 300, 140], 40, 0.5))),
        put(focus('more', brush([80, 300, 500, 310], 30, 0.5))),
        put(background('ground', 'blur', brush([20, 400, 600, 430], 30, 0.5), 0.8)),
        { type: 'erase', shape: brush([200, 130], 25) },
      ];
      // A limit at which the fits leave tiers of other settings to fill ahead.
      const options = { budgetBytes: 16_000 };
      const plain = open(picture, options).session;
      const ahead = open(picture, options).session;
      const partly = open(picture, options).session;
      let worked = 0;
      let doc = EMPTY_DOC;
      for (const edit of edits) {
        doc = applyEdit(doc, edit);
        while (ahead.prefill(50)) worked++;
        for (let i = 0; i < 5; i++) partly.prefill(37);
        const expected = plain.encode(doc);
        if (!expected.ok) throw new Error(expected.reason);
        for (const session of [ahead, partly]) {
          const result = session.encode(doc);
          if (!result.ok) throw new Error(result.reason);
          expect(result.bytes).toEqual(expected.bytes);
        }
      }
      expect(worked).toBeGreaterThan(0);
      while (ahead.prefill(1000));
      expect(ahead.prefill(1000)).toBe(false);
    },
  );

  it('never exceeds the limit over a long random editing session', () => {
    const rand = random(5);
    const { session } = open(photo, { budgetBytes: 11_000 });
    const history = new History();
    for (let i = 0; i < 40; i++) {
      const pick = rand();
      if (pick < 0.15 && history.canUndo) {
        history.undo();
      } else if (pick < 0.2 && history.canRedo) {
        history.redo();
      } else if (pick < 0.8) {
        const id = `r${Math.floor(rand() * 6)}`;
        const shape = brush(
          [rand() * 480, rand() * 360, rand() * 480, rand() * 360, rand() * 480, rand() * 360],
          5 + rand() * 60,
          rand(),
        );
        const methods = ['blur', 'smooth', 'coarse', 'mosaic'] as const;
        const kind = rand();
        history.push(
          history.current.regions.some((r) => r.id === id) && rand() < 0.5
            ? { type: 'add-part', id, part: { shape, mode: rand() < 0.8 ? 'add' : 'subtract' } }
            : put(
                kind < 0.5
                  ? focus(id, shape, rand())
                  : background(id, methods[Math.floor(rand() * 4)], shape, rand()),
              ),
        );
      } else {
        const id = `c${Math.floor(rand() * 4)}`;
        const shape = box(
          rand() * 500 - 20,
          rand() * 380 - 20,
          1 + rand() * 200,
          1 + rand() * 200,
          rand() < 0.5 ? 'rect' : 'ellipse',
        );
        history.push(
          put(
            cover(id, shape, rand() < 0.5 ? [rand() * 255, rand() * 255, rand() * 255] : undefined),
          ),
        );
      }
      const result = session.encode(history.current);
      if (!result.ok) throw new Error(`step ${i}: ${result.reason}`);
      expect(result.bytes.length).toBeLessThanOrEqual(11_000);
      // 11 kB is far from what this picture needs at its best: nothing excuses unused bytes.
      expect(result.saturated).toBe(false);
      expect(11_000 - result.bytes.length).toBeLessThanOrEqual(UNUSED_AT_MOST);
    }
  });

  it('tells a region that is already faithful from one that could be better', () => {
    // Left half flat, right half grain.
    const image = solid(320, 240, [120, 130, 140]);
    const rand = random(9);
    for (let y = 0; y < 240; y++) {
      for (let x = 160; x < 320; x++)
        image.data.fill(rand() * 255, (y * 320 + x) * 4, (y * 320 + x) * 4 + 3);
    }
    const { session } = open(image, { budgetBytes: 9_000, size: { width: 320, height: 240 } });
    const flat = session.inspect({ x0: 16, y0: 16, x1: 144, y1: 224 });
    expect(flat.verdict).toBe('faithful');
    expect(flat.detail).toBeLessThan(1);
    const grain = session.inspect({ x0: 176, y0: 16, x1: 304, y1: 224 });
    expect(grain.verdict).toBe('improvable');
    expect(grain.detail).toBeGreaterThan(20);
    expect(grain.bytes).toBeGreaterThan(flat.bytes * 5);
    // The most expensive tiles are in the grain.
    for (const tile of session.costliest(3)) expect(tile.x0).toBeGreaterThanOrEqual(128);
  });

  it('says there is no room when everything is in focus and the limit is tight', () => {
    const { session } = open(photo, { budgetBytes: 7_000, size: { width: 480, height: 360 } });
    const everything = put(focus('all', box(0, 0, 480, 360)));
    const result = session.encode(applyEdit(EMPTY_DOC, everything));
    expect(result.ok).toBe(true);
    expect(session.inspect({ x0: 0, y0: 260, x1: 480, y1: 360 }).verdict).toBe('no-room');
  });

  it('does not say there is no room for a focus region that already shows the source', () => {
    // Mosaic everywhere else: the rest has nothing to give, and the focus has plenty.
    const { session } = open(photo, { budgetBytes: 16_000, size: { width: 480, height: 360 } });
    const doc = [
      put(background('rest', 'mosaic', box(0, 0, 480, 360))),
      put(focus('middle', brush([240, 180], 150, 0.2))),
    ].reduce(applyEdit, EMPTY_DOC);
    const result = session.encode(doc);
    if (!result.ok) throw new Error(result.reason);
    expect(result).toMatchObject({ yielded: 1, saturated: false, noRoom: false });
    expect(psnr(toLuma(session.edited()), toLuma(session.preview()), mask)).toBeGreaterThan(40);
  });

  it('writes nothing of what a cover hides into the file', async () => {
    // Two pictures that differ only under the cover: one with noise there.
    const rect = { x: 150, y: 100, w: 140, h: 90 };
    const noisy = { ...photo, data: photo.data.slice() };
    const rand = random(1);
    for (let y = rect.y; y < rect.y + rect.h; y++) {
      for (let x = rect.x; x < rect.x + rect.w; x++) {
        const p = (y * 480 + x) * 4;
        for (let c = 0; c < 3; c++) noisy.data[p + c] = rand() * 255;
      }
    }
    const inside = (inset: number, visit: (p: number) => void) => {
      for (let y = rect.y + inset; y < rect.y + rect.h - inset; y++) {
        for (let x = rect.x + inset; x < rect.x + rect.w - inset; x++) visit((y * 480 + x) * 4);
      }
    };
    for (const color of [[40, 90, 200] as [number, number, number], undefined]) {
      const doc = applyEdit(EMPTY_DOC, put(cover('c', box(rect.x, rect.y, rect.w, rect.h), color)));
      const [plain, hidden] = await Promise.all(
        [photo, noisy].map(async (image) => {
          const { session } = open(image, {
            budgetBytes: 9_000,
            size: { width: 480, height: 360 },
          });
          const result = session.encode(doc);
          if (!result.ok) throw new Error(result.reason);
          return decodeJpeg(result.bytes);
        }),
      );
      // The decoded cover does not follow what is under it...
      const a: number[] = [];
      const b: number[] = [];
      inside(0, (p) => {
        a.push(noisy.data[p] + noisy.data[p + 1] + noisy.data[p + 2]);
        b.push(hidden.data[p] + hidden.data[p + 1] + hidden.data[p + 2]);
      });
      expect(Math.abs(correlation(a, b))).toBeLessThan(0.05);
      // ...and away from its edge it is the same whatever was under it, a solid one its colour.
      let most = 0;
      inside(16, (p) => {
        for (let c = 0; c < 3; c++) {
          most = Math.max(most, Math.abs(plain.data[p + c] - hidden.data[p + c]));
          if (color) expect(Math.abs(hidden.data[p + c] - color[c])).toBeLessThanOrEqual(8);
        }
      });
      expect(most).toBeLessThanOrEqual(6);
    }
  });

  it('makes the same file whatever a cover hides', () => {
    // The same picture with two unrelated things under the cover: noise, and another picture.
    const rect = { x: 150, y: 100, w: 140, h: 90 };
    const hiding = (channel: (p: number) => number) => {
      const image = { ...photo, data: photo.data.slice() };
      for (let y = rect.y; y < rect.y + rect.h; y++) {
        for (let x = rect.x; x < rect.x + rect.w; x++) {
          const p = (y * 480 + x) * 4;
          for (let c = 0; c < 3; c++) image.data[p + c] = channel(p + c);
        }
      }
      return image;
    };
    const rand = random(3);
    const noisy = hiding(() => rand() * 255);
    const other = syntheticPhoto(480, 360, 7);
    const pictured = hiding((i) => other.data[i]);
    const shape = box(rect.x, rect.y, rect.w, rect.h);
    const blur = put(background('ground', 'blur', brush([20, 300, 400, 330], 30, 0.5)));
    for (const size of [
      { width: 480, height: 360 },
      { width: 360, height: 270 },
    ]) {
      for (const color of [[40, 90, 200] as [number, number, number], undefined]) {
        const covered = put(cover('c', shape, color));
        const docs = [
          applyEdit(EMPTY_DOC, covered),
          [clearFace, blur, covered].reduce(applyEdit, EMPTY_DOC),
        ];
        const files = [noisy, pictured].map((image) => {
          const { session } = open(image, { budgetBytes: 9_000, size });
          // Other documents first, with and without a cover, then the ones compared.
          session.encode([clearFace, blur].reduce(applyEdit, EMPTY_DOC));
          session.encode(applyEdit(EMPTY_DOC, put(cover('c', box(0, 0, 50, 50), [0, 0, 0]))));
          return docs.map((doc) => {
            const result = session.encode(doc);
            if (!result.ok) throw new Error(result.reason);
            return result.bytes;
          });
        });
        expect(files[0], `${size.width} ${color ?? 'smooth'}`).toEqual(files[1]);
      }
    }
  });

  it('hands out a clean file even when the encoder has missed a cover', async () => {
    // Stripes of black and white under the covers: any of it in the file shows at once.
    const image = syntheticPhoto(480, 360, 57);
    for (let y = 200; y < 300; y++) {
      for (let x = 100; x < 260; x++)
        image.data.fill((x >> 2) & 1 ? 255 : 0, (y * 480 + x) * 4, (y * 480 + x) * 4 + 3);
    }
    const range = async (bytes: Uint8Array) => {
      const { data } = await decodeJpeg(bytes);
      let [low, high] = [255, 0];
      for (let y = 210; y < 290; y++) {
        for (let x = 110; x < 250; x++) {
          low = Math.min(low, data[(y * 480 + x) * 4]);
          high = Math.max(high, data[(y * 480 + x) * 4]);
        }
      }
      return high - low;
    };
    const fills = [
      cover('c', box(100, 200, 160, 100), [90, 90, 90]),
      cover('c', box(100, 200, 160, 100)),
    ];
    for (const fill of fills) {
      const doc = applyEdit(applyEdit(EMPTY_DOC, clearFace), put(fill));
      const wanted = open(image, { budgetBytes: 30_000, size: image }).session.encode(doc);
      if (!wanted.ok) throw new Error('did not fit');
      // Nothing wrong: the file there is.
      const { session } = open(image, { budgetBytes: 30_000, size: image });
      expect(finish(session.exportSteps(doc))).toMatchObject({
        again: false,
        result: { ok: true },
      });

      for (const harm of ['nothing', 'one pixel', 'kept'] as const) {
        const { session } = open(image, { budgetBytes: 30_000, size: image });
        const read = JpegCodec.prototype.refresh;
        const refresh = vi.spyOn(JpegCodec.prototype, 'refresh');
        refresh.mockImplementation(function (this: JpegCodec, rect) {
          if (harm !== 'one pixel') return;
          // One pixel of the cover is not there yet when the encoder reads it.
          const { data } = session.edited();
          const at = (250 * 480 + 180) * 4;
          const was = data[at];
          data[at] = 255 - was;
          read.call(this, rect);
          data[at] = was;
        });
        const result = session.encode(doc);
        refresh.mockRestore();
        if (!result.ok) throw new Error('did not fit');
        if (harm !== 'one pixel') expect(await range(result.bytes)).toBeGreaterThan(100);
        if (harm === 'kept') {
          // The encoder is right again by now; the file kept for the document is not.
          session.encode(EMPTY_DOC);
          expect(session.encode(doc)).toMatchObject({ bytes: result.bytes });
        }
        const { result: handed, again } = finish(session.exportSteps(doc));
        if (!handed.ok) throw new Error('did not fit');
        expect(again).toBe(true);
        expect(await range(handed.bytes)).toBeLessThan(40);
        expect(handed.bytes).toEqual(wanted.bytes);
        // And from then on.
        expect(session.encode(doc)).toMatchObject({ ok: true, bytes: wanted.bytes });
        expect(finish(session.exportSteps(doc)).again).toBe(false);
      }
    }
    // An encoder that never reads covers: no file rather than a wrong one.
    const { session } = open(image, { budgetBytes: 30_000, size: image });
    const refresh = vi.spyOn(JpegCodec.prototype, 'refresh').mockImplementation(() => {});
    try {
      expect(() => finish(session.exportSteps(applyEdit(EMPTY_DOC, put(fills[0]))))).toThrow(
        /still in the file/,
      );
    } finally {
      refresh.mockRestore();
    }
  });

  it('fits the rate model again when the covers change, and only then', () => {
    const { session } = open(photo, { budgetBytes: 9_000, size: { width: 480, height: 360 } });
    const adopt = vi.spyOn(JpegCodec.prototype, 'adopt');
    const fits = (doc: EditDoc) => {
      adopt.mockClear();
      expect(session.encode(doc).ok).toBe(true);
      return adopt.mock.calls.length > 0;
    };
    const plate = put(cover('c', box(20, 20, 100, 60), [0, 0, 0]));
    try {
      const face = applyEdit(EMPTY_DOC, clearFace);
      expect(fits(face)).toBe(false);
      const covered = applyEdit(face, plate);
      expect(fits(covered)).toBe(true);
      const blurred = applyEdit(
        covered,
        put(background('ground', 'blur', brush([20, 300, 400, 330], 30, 0.5))),
      );
      expect(fits(blurred)).toBe(false);
      expect(fits(applyEdit(blurred, put(cover('c', box(300, 20, 100, 60)))))).toBe(true);
      expect(fits(applyEdit(blurred, { type: 'remove-region', id: 'c' }))).toBe(false);
    } finally {
      adopt.mockRestore();
    }
  });

  it('can be stopped while it fits the rate model again, and gives the same file after', () => {
    const options = { budgetBytes: 9_000, size: { width: 480, height: 360 } };
    const blur = put(background('ground', 'blur', brush([20, 300, 400, 330], 30, 0.5)));
    const before = [clearFace, blur].reduce(applyEdit, EMPTY_DOC);
    const doc = applyEdit(before, put(cover('c', box(20, 20, 100, 60))));
    const bytesOf = (result: ReturnType<Session['encode']>) => {
      if (!result.ok) throw new Error(result.reason);
      return result.bytes;
    };
    const expected = bytesOf(open(photo, options).session.encode(doc));
    const { session } = open(photo, options);
    session.encode(before);
    const stops = [
      // The cover drawn, then the picture under the covers alone handed to the codec.
      ['render', 'transform', 'transform'],
      // The cover is drawn already: the picture handed over again, and the calibration's first
      // plan and encode.
      ['render', 'transform', 'plan', 'encode'],
    ];
    for (const expectedSteps of stops) {
      const steps = session.encodeSteps(doc);
      const done = expectedSteps.map(() => steps.next().value);
      expect(done).toEqual(expectedSteps);
      steps.return(undefined as never);
      expect(() => session.regionTable()).toThrow();
    }
    expect(bytesOf(session.encode(doc))).toEqual(expected);
    const fresh = open(photo, options).session;
    expect(bytesOf(session.encode(before))).toEqual(bytesOf(fresh.encode(before)));
  });

  it('gives the same file after being stopped at any step, whatever comes next', () => {
    // A quarter of the picture, as it is encoded some hundred times over.
    const small = syntheticPhoto(240, 180, 7);
    const options = {
      budgetBytes: 4_500,
      size: { width: 240, height: 180 },
      documentSize: { width: 480, height: 360 },
    };
    const bytesOf = (result: ReturnType<Session['encode']>) => {
      if (!result.ok) throw new Error(result.reason);
      return result.bytes;
    };
    const plate = put(cover('c', box(20, 20, 100, 60)));
    const blurred = put(background('all', 'blur', box(0, 0, 480, 360)));
    const stroke = put(focus('spot', brush([400, 300], 20, 0.5)));
    // A cover alone and a background alone: with both, fitting the rate model reads the picture
    // again and would hide a change the codec had missed.
    for (const edits of [[plate], [blurred], [clearFace, plate, blurred]]) {
      const stopped = edits.reduce(applyEdit, EMPTY_DOC);
      const nexts = [stopped, applyEdit(stopped, stroke), EMPTY_DOC];
      const expected = nexts.map((doc) => bytesOf(open(small, options).session.encode(doc)));
      const count = [...open(small, options).session.encodeSteps(stopped)].length;
      expect(count).toBeGreaterThan(3);
      for (let stop = 1; stop <= count; stop++) {
        const { session } = open(small, options);
        for (const [i, next] of nexts.entries()) {
          const steps = session.encodeSteps(stopped);
          for (let n = 0; n < stop; n++) steps.next();
          steps.return(undefined as never);
          expect(bytesOf(session.encode(next)), `stopped at ${stop}, then ${i}`).toEqual(
            expected[i],
          );
        }
      }
    }
  });

  it('takes a mask from outside as a focus region', () => {
    const map = new Uint8Array(48 * 36);
    for (let y = 12; y < 22; y++) map.fill(255, y * 48 + 16, y * 48 + 28);
    const options = { budgetBytes: 14_000, size: { width: 480, height: 360 } };
    const plain = open(photo, options);
    const { session } = open(photo, options);
    session.encode(applyEdit(EMPTY_DOC, put(focus('subject', maskShape(48, 36, map)))));
    const gain =
      psnr(source, toLuma(session.preview()), mask) -
      psnr(source, toLuma(plain.session.preview()), mask);
    expect(gain).toBeGreaterThan(2);
  });
});

describe('a preview from a smaller copy', () => {
  it('reads documents in the coordinates of the full picture', () => {
    const small = syntheticPhoto(240, 180, 7);
    const options = { budgetBytes: 6000, size: { width: 240, height: 180 } };
    const full = [
      put(focus('face', brush([180, 170, 260, 170], 40, 0.3))),
      put(background('ground', 'blur', box(0, 280, 480, 80))),
    ].reduce(applyEdit, EMPTY_DOC);
    const halved = [
      put(focus('face', brush([90, 85, 130, 85], 20, 0.3))),
      put(background('ground', 'blur', box(0, 140, 240, 40))),
    ].reduce(applyEdit, EMPTY_DOC);
    const framed = open(small, { ...options, documentSize: { width: 480, height: 360 } }).session;
    const plain = open(small, options).session;
    const a = framed.encode(full);
    const b = plain.encode(halved);
    if (!a.ok || !b.ok) throw new Error('no result');
    expect(a.bytes).toEqual(b.bytes);
    expect(framed.inspect({ x0: 140, y0: 130, x1: 300, y1: 210 })).toEqual(
      plain.inspect({ x0: 70, y0: 65, x1: 150, y1: 105 }),
    );
    expect(() => openSession(small, { ...options, documentSize: { width: 0, height: 3 } })).toThrow(
      RangeError,
    );
  });
});

describe('where the bytes went', () => {
  const photo = syntheticPhoto(480, 360, 52);
  const options = { budgetBytes: 14_000, size: { width: 480, height: 360 } };
  const doc = [
    put(focus('face', brush([180, 170, 260, 170], 55, 0.2))),
    put(background('ground', 'blur', box(0, 280, 480, 80))),
    // On whole MCUs, so that its blocks are flat in every component.
    put(cover('logo', box(400, 16, 64, 48), [200, 30, 30])),
    put(focus('away', box(900, 900, 10, 10))),
  ].reduce(applyEdit, EMPTY_DOC);

  it('adds the region table up to the file', () => {
    const { session } = open(photo, options);
    const result = session.encode(doc);
    if (!result.ok) throw new Error(result.reason);
    const { rows, headerBytes } = session.regionTable();
    expect(rows.map((r) => r.id)).toEqual(['face', 'ground', 'logo', 'away', null]);
    expect(rows.reduce((sum, r) => sum + r.pixels, 0)).toBe(480 * 360);
    const total = rows.reduce((sum, r) => sum + r.bytes, 0) + headerBytes;
    expect(Math.abs(total - result.bytes.length)).toBeLessThan(1);
    for (const r of rows) {
      expect(r.bitsPerPixel).toBeCloseTo(r.pixels ? (r.bytes * 8) / r.pixels : 0, 9);
    }
    const [face, ground, logo, away, rest] = rows;
    // The blurred ground costs less per pixel than the rest.
    expect(logo.pixels).toBe(64 * 48);
    // A flat block costs a DC difference and an end of block: a few bits for 64 pixels.
    expect(logo.bitsPerPixel).toBeLessThan(0.25);
    expect(ground.bitsPerPixel).toBeLessThan(rest.bitsPerPixel);
    expect(away).toMatchObject({ pixels: 0, bytes: 0, bitsPerPixel: 0 });
    expect(away.psnr).toBeNaN();
    // The same pixels marked as background instead of focus: fewer bytes there.
    const lighter = applyEdit(
      doc,
      put(background('face', 'coarse', brush([180, 170, 260, 170], 55, 0.2))),
    );
    session.encode(lighter);
    const asBackground = session.regionTable().rows[0];
    expect(asBackground.pixels).toBe(face.pixels);
    expect(asBackground.bitsPerPixel).toBeLessThan(face.bitsPerPixel * 0.7);
  });

  it('sets each row against what plain compression gives there', () => {
    const { session } = open(photo, options);
    const plain = session.regionTable().rows;
    expect(plain).toHaveLength(1);
    expect(plain[0].uneditedPsnr).toBe(plain[0].psnr);
    const face = put(focus('face', brush([180, 170, 260, 170], 55, 0.2)));
    session.encode(applyEdit(EMPTY_DOC, face));
    const [focused, rest] = session.regionTable().rows;
    expect(focused.psnr).toBeGreaterThan(focused.uneditedPsnr + 1);
    expect(rest.psnr).toBeLessThan(rest.uneditedPsnr);
    expect(rest.uneditedPsnr).toBeCloseTo(plain[0].psnr, 0);
    // The same in a session that has seen nothing else.
    const fresh = open(photo, options).session;
    fresh.encode(applyEdit(EMPTY_DOC, face));
    expect(fresh.regionTable().rows.map((r) => r.uneditedPsnr)).toEqual([
      focused.uneditedPsnr,
      rest.uneditedPsnr,
    ]);
  });

  it('adds the rate map up to the file without its header', () => {
    const { session } = open(photo, options);
    const result = session.encode(doc);
    if (!result.ok) throw new Error(result.reason);
    const map = session.rateMap();
    expect([map.cellsX, map.cellsY]).toEqual([60, 45]);
    let bits = 0;
    for (const bpp of map.bitsPerPixel) bits += bpp * 64;
    const header = session.regionTable().headerBytes;
    expect(Math.abs(bits / 8 - (result.bytes.length - header))).toBeLessThan(1);
    // The blurred ground is cheaper per pixel than the grain it was.
    const plain = open(photo, options).session.rateMap();
    const cell = 40 * 60 + 30;
    expect(map.bitsPerPixel[cell]).toBeLessThan(plain.bitsPerPixel[cell]);
  });

  it('gives the same table and map for a document met again', () => {
    const { session } = open(photo, options);
    session.encode(doc);
    const table = session.regionTable();
    const map = session.rateMap();
    session.encode(applyEdit(doc, put(focus('more', box(0, 0, 200, 100)))));
    session.encode(doc);
    expect(session.regionTable()).toEqual(table);
    expect(session.rateMap()).toEqual(map);
  });
});

describe('documents at the edges', () => {
  const photo = syntheticPhoto(320, 240, 7);
  const options = { budgetBytes: 8_000, size: { width: 320, height: 240 } };
  const bytesOf = (result: ReturnType<Session['encode']>) => {
    if (!result.ok) throw new Error(result.reason);
    return result.bytes;
  };

  it('gives the unedited file for regions that change nothing', () => {
    const { session, first } = open(photo, options);
    const nothing = [
      put(background('outside', 'blur', box(-500, -500, 100, 100))),
      put(cover('erased', box(10, 10, 50, 50))),
      { type: 'erase', shape: box(0, 0, 100, 100) } as Edit,
      put({ id: 'none', treatment: { kind: 'focus', strength: 1 }, parts: [] }),
    ].reduce(applyEdit, EMPTY_DOC);
    expect(bytesOf(session.encode(nothing))).toEqual(first.bytes);
    expect(session.encode(nothing)).toMatchObject({ noRoom: false, weightEffect: 1 });
  });

  it('handles regions over the whole image', () => {
    for (const region of [
      focus('all', box(0, 0, 320, 240)),
      background('all', 'blur', box(-10, -10, 400, 300)),
      background('all', 'mosaic', box(0, 0, 320, 240)),
      cover('all', box(0, 0, 320, 240), [10, 200, 30]),
      cover('all', box(0, 0, 320, 240)),
    ]) {
      const { session } = open(photo, options);
      const result = session.encode(applyEdit(EMPTY_DOC, put(region)));
      expect(result.ok, region.treatment.kind).toBe(true);
      expect(bytesOf(result).length).toBeLessThanOrEqual(8_000);
    }
  });

  it('stretches a mask of another size over the image', () => {
    const { session } = open(photo, options);
    for (const [w, h] of [
      [1, 1],
      [7, 5],
      [640, 480],
      [33, 400],
    ]) {
      const map = new Uint8Array(w * h).fill(255, 0, Math.ceil((w * h) / 2));
      const result = session.encode(applyEdit(EMPTY_DOC, put(focus('mask', maskShape(w, h, map)))));
      expect(bytesOf(result).length).toBeLessThanOrEqual(8_000);
    }
  });

  it('takes thousands of regions', () => {
    const { session } = open(photo, options);
    const rand = random(3);
    const regions: Region[] = [];
    const methods = ['blur', 'smooth', 'coarse', 'mosaic'] as const;
    for (let i = 0; i < 3000; i++) {
      const shape = brush([rand() * 320, rand() * 240], 1 + rand() * 6, rand());
      const pick = rand();
      regions.push(
        pick < 0.4
          ? focus(`f${i}`, shape, rand())
          : pick < 0.8
            ? background(`b${i}`, methods[i % 4], shape, rand())
            : cover(`c${i}`, box(rand() * 320, rand() * 240, 3, 3), [0, 0, 0]),
      );
    }
    const started = performance.now();
    const result = session.encode({ regions });
    expect(bytesOf(result).length).toBeLessThanOrEqual(8_000);
    expect(session.regionTable().rows).toHaveLength(3001);
    expect(performance.now() - started).toBeLessThan(20_000);
  });

  it('edits a tiny image', () => {
    for (const [w, h] of [
      [1, 1],
      [7, 9],
      [17, 3],
    ]) {
      const image = syntheticPhoto(w, h, 2);
      const { session } = open(image, { budgetBytes: 2_000, size: { width: w, height: h } });
      for (const region of [
        focus('f', box(0, 0, w, h)),
        background('b', 'mosaic', box(0, 0, w, h)),
        cover('c', box(0, 0, 1, 1)),
      ]) {
        const result = session.encode(applyEdit(EMPTY_DOC, put(region)));
        expect(bytesOf(result).length).toBeLessThanOrEqual(2_000);
      }
    }
  });

  it('stays within a limit just above the smallest file, whatever the document', () => {
    const opened = openSession(photo, { budgetBytes: 100, size: { width: 320, height: 240 } });
    if (opened.ok || opened.reason !== 'below-minimum') throw new Error('100 bytes should not fit');
    const floor = opened.minBytes;
    const { session } = open(photo, { budgetBytes: floor + 50, size: { width: 320, height: 240 } });
    const rand = random(4);
    for (let i = 0; i < 6; i++) {
      const doc = applyEdit(
        EMPTY_DOC,
        put(
          i % 2
            ? focus('f', brush([rand() * 320, rand() * 240], 80, 0.5))
            : background('b', 'blur', brush([rand() * 320, rand() * 240], 80, 0.5)),
        ),
      );
      const result = session.encode(doc);
      if (result.ok) expect(result.bytes.length).toBeLessThanOrEqual(floor + 50);
      else expect(result.minBytes).toBeGreaterThan(floor + 50);
    }
  });
});

describe('the blockiness limit', () => {
  const photo = syntheticPhoto(480, 360, 52);
  const wide = put(focus('wide', brush([180, 170, 260, 170], 110, 0.2)));
  // Everything the stroke (its radius and half its soft edge) and its feathering do not reach.
  const reach = 110 * 1.1 + 12;
  const rest = new Uint8Array(480 * 360);
  for (let y = 0; y < 360; y++) {
    for (let x = 0; x < 480; x++) {
      const dx = Math.max(180 - x, 0, x - 260);
      rest[y * 480 + x] = Math.hypot(dx, y - 170) > reach ? 1 : 0;
    }
  }
  const restBlockiness = (session: Session) =>
    blockiness(toLuma(session.preview()), 480, 360, rest);

  it('leaves the brush alone when the rest of the picture can afford it', () => {
    const { session } = open(photo, { budgetBytes: 14_000, size: { width: 480, height: 360 } });
    const result = session.encode(applyEdit(EMPTY_DOC, wide));
    expect(result).toMatchObject({ ok: true, weightEffect: 1, noRoom: false });
    expect(restBlockiness(session)).toBeLessThan(BLOCKINESS_LIMIT);
  });

  it('tries weights under 2 before giving the brush up', () => {
    const { session } = open(photo, { budgetBytes: 6_000, size: { width: 480, height: 360 } });
    const radius = Math.sqrt((0.3 * 480 * 360) / Math.PI);
    const disc = put(focus('disc', brush([240, 180], radius, 0.2)));
    const result = session.encode(applyEdit(EMPTY_DOC, disc));
    if (!result.ok) throw new Error(result.reason);
    // 16 ** 0.25 = 2 is too much here, but a weight above 1 is not.
    expect(result.weightEffect).toBeGreaterThan(0);
    expect(result.weightEffect).toBeLessThan(0.25);
    const far = new Uint8Array(480 * 360);
    for (let y = 0; y < 360; y++) {
      for (let x = 0; x < 480; x++)
        far[y * 480 + x] = Math.hypot(x - 240, y - 180) > radius * 1.1 + 12 ? 1 : 0;
    }
    expect(blockiness(toLuma(session.preview()), 480, 360, far)).toBeLessThanOrEqual(
      BLOCKINESS_LIMIT,
    );
  });

  it('leaves flat blocks out of what the rest has given', () => {
    // Two thirds flat grey: those blocks are at their floor at any rate. The grain on the right
    // still has plenty to give at this limit.
    const image = syntheticPhoto(480, 360, 52);
    for (let y = 0; y < 360; y++) image.data.fill(128, y * 480 * 4, (y * 480 + 320) * 4);
    const { session } = open(image, { budgetBytes: 30_000, size: { width: 480, height: 360 } });
    const spot = put(focus('spot', brush([400, 180], 40, 0.2)));
    const result = session.encode(applyEdit(EMPTY_DOC, spot));
    if (!result.ok) throw new Error(result.reason);
    expect(result.yielded).toBeLessThan(0.5);
    expect(result.noRoom).toBe(false);
  });

  it('leaves a coarse background out of the limit, and only that', () => {
    const options = { budgetBytes: 9_000, size: { width: 480, height: 360 } };
    const alone = open(photo, options).session;
    const first = alone.encode(applyEdit(EMPTY_DOC, wide));
    const { session } = open(photo, options);
    const coarse = put(background('rest', 'coarse', box(0, 0, 480, 360)));
    const both = session.encode([wide, coarse].reduce(applyEdit, EMPTY_DOC));
    if (!first.ok || !both.ok) throw new Error('encode failed');
    expect(both.weightEffect).toBeGreaterThanOrEqual(first.weightEffect);
    // The coarse region gives up bytes the limit would not let the rest give; the faces get them.
    const row = (s: Session, id: string | null) => s.regionTable().rows.find((r) => r.id === id);
    expect(row(session, 'rest')?.pixels).toBe(row(alone, null)?.pixels);
    expect(row(session, 'rest')?.bytes).toBeLessThan(row(alone, null)?.bytes ?? 0);
    expect(row(session, 'wide')?.psnr).toBeGreaterThan((row(alone, 'wide')?.psnr ?? 0) + 0.5);
    expect(restBlockiness(session)).toBeGreaterThan(restBlockiness(alone));

    // The part of the rest that is not coarse is still held to the limit, at a limit that leaves
    // room for that once the weights are cut.
    const tight = open(photo, { ...options, budgetBytes: 7_500 }).session;
    const left = put(background('left', 'coarse', box(0, 0, 160, 360)));
    const result = tight.encode([wide, left].reduce(applyEdit, EMPTY_DOC));
    if (!result.ok) throw new Error(result.reason);
    expect(result.weightEffect).toBeLessThan(1);
    const right = Uint8Array.from(rest, (v, i) => (i % 480 >= 168 ? v : 0));
    expect(blockiness(toLuma(tight.preview()), 480, 360, right)).toBeLessThanOrEqual(
      BLOCKINESS_LIMIT,
    );
  });

  it('cuts the brush weight rather than let the rest fall apart, and says there is no room', () => {
    const { session } = open(photo, { budgetBytes: 7_000, size: { width: 480, height: 360 } });
    const result = session.encode(applyEdit(EMPTY_DOC, wide));
    if (!result.ok) throw new Error(result.reason);
    expect(result.weightEffect).toBeLessThan(1);
    expect(result.noRoom).toBe(true);
    expect(result.bytes.length).toBeLessThanOrEqual(7_000);
    expect(restBlockiness(session)).toBeLessThanOrEqual(BLOCKINESS_LIMIT);
    expect(session.inspect({ x0: 180, y0: 280, x1: 260, y1: 330 }).verdict).toBe('no-room');
  });
});
