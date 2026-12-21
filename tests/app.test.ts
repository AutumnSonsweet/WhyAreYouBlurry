import { describe, expect, it } from 'vitest';
import { EditLog, MAX_STEPS } from '../src/app/edit-log.ts';
import {
  amount,
  exportName,
  limitAmount,
  parseLimit,
  share,
  sizeLabel,
} from '../src/app/format.ts';
import { decodeFailure, decodeSize, intake } from '../src/app/intake.ts';
import { Labels, labelSize } from '../src/app/labels.ts';
import { OWNED, soften, tidy } from '../src/app/matte.ts';
import { clearEdits, lookOf, paintEdits, rowKey, treatEdits } from '../src/app/roles.ts';
import { encodePng } from '../src/cli/decode.ts';
import { applyEdit, type Edit, type EditDoc, EMPTY_DOC } from '../src/edit/document.ts';
import { RegionRenderer } from '../src/edit/render.ts';
import { maskShape } from '../src/edit/shape.ts';
import { EMPTY_RECT } from '../src/image.ts';
import { box, brush, random, solid } from './helpers.ts';

const focus = { kind: 'focus' } as const;
const blur = { kind: 'background', method: 'blur' } as const;
const mosaic = { kind: 'background', method: 'mosaic' } as const;
const black = { kind: 'cover', fill: 'solid', color: [0, 0, 0] } as const;
const apply = (doc: EditDoc, edits: Edit[]) => edits.reduce(applyEdit, doc);

describe('roles', () => {
  it('paints exclusively: the latest stroke decides where strokes cross', () => {
    let doc = apply(EMPTY_DOC, paintEdits(EMPTY_DOC, focus, box(0, 0, 100, 100), 1));
    doc = apply(doc, paintEdits(doc, blur, box(50, 0, 100, 100), 0.6));
    expect(doc.regions.map((r) => r.id)).toEqual(['focus', 'background-blur']);
    const labels = new Labels({ width: 200, height: 100 });
    labels.update(doc);
    expect(labels.regions[labels.regionAt(25, 50)].id).toBe('focus');
    // Focus would win over background by the document's rules; the eraser pass took it out.
    expect(labels.regions[labels.regionAt(75, 50)].id).toBe('background-blur');
    expect(labels.regionAt(175, 50)).toBe(-1);
    expect(doc.regions[1].treatment).toEqual({ kind: 'background', method: 'blur', strength: 0.6 });
  });

  it('leaves covers in place under every tool but the eraser and another cover', () => {
    const red = { kind: 'cover', fill: 'solid', color: [255, 0, 0] } as const;
    const covered = apply(EMPTY_DOC, paintEdits(EMPTY_DOC, black, box(50, 20, 40, 40), 1));
    const at = (doc: EditDoc) => {
      const labels = new Labels({ width: 200, height: 100 });
      labels.update(doc);
      const index = labels.regionAt(70, 40);
      return index < 0 ? null : labels.regions[index].id;
    };
    const everything = box(0, 0, 200, 100);
    const mask = maskShape(1, 1, Uint8Array.of(255));
    for (const role of [focus, blur, mosaic]) {
      for (const shape of [everything, mask]) {
        const doc = apply(covered, paintEdits(covered, role, shape, 1));
        expect(at(doc)).toBe('cover-000000');
        const saved = apply(
          covered,
          JSON.parse(JSON.stringify(paintEdits(covered, role, shape, 1))),
        );
        expect(at(saved)).toBe('cover-000000');
      }
    }
    expect(at(apply(covered, paintEdits(covered, red, everything, 1)))).toBe('cover-ff0000');
    expect(at(apply(covered, [{ type: 'erase', shape: everything }]))).toBe(null);
  });

  it('names regions by what they do', () => {
    expect(rowKey(black)).toBe('cover-000000');
    expect(rowKey({ kind: 'cover', fill: 'inpaint' })).toBe('cover-inpaint');
    const doc = apply(EMPTY_DOC, [
      ...paintEdits(EMPTY_DOC, mosaic, box(0, 0, 10, 10), 1),
      ...paintEdits(EMPTY_DOC, black, box(20, 0, 10, 10), 1),
    ]);
    expect(doc.regions.map(lookOf).map((l) => [l.name, l.tag])).toEqual([
      ['背景', '马赛克'],
      ['遮挡', '纯色'],
    ]);
    const half = { kind: 'background', method: 'mosaic', strength: 0.5 } as const;
    expect(treatEdits(doc, 'background-mosaic', half)).toEqual([
      { type: 'set-treatment', id: 'background-mosaic', treatment: half },
    ]);
    expect(treatEdits(doc, 'background-mosaic', { ...half, strength: 1 })).toEqual([]);
    expect(treatEdits(doc, 'background-blur', half)).toEqual([]);
    expect(apply(doc, clearEdits(doc))).toEqual(EMPTY_DOC);
  });
});

describe('the edit log', () => {
  const stroke = (log: EditLog, x: number) =>
    log.push(paintEdits(log.doc, focus, brush([x, 10, x + 5, 10], 4), 1));

  it('undoes and redoes one action at a time, and survives storage', () => {
    const log = new EditLog();
    expect(log.push([{ type: 'erase', shape: box(0, 0, 5, 5) }])).toBe(false);
    stroke(log, 0);
    stroke(log, 20);
    const two = log.doc;
    expect(log.undo()).toBe(true);
    expect(log.doc.regions[0].parts).toHaveLength(1);
    expect(log.redo()).toBe(true);
    expect(log.doc).toBe(two);
    log.undo();
    stroke(log, 40);
    expect(log.canRedo).toBe(false);
    const back = EditLog.fromJSON(JSON.parse(JSON.stringify(log)));
    expect(back.doc).toEqual(log.doc);
    back.undo();
    log.undo();
    expect(back.doc).toEqual(log.doc);
    expect(() => EditLog.fromJSON({ base: [], steps: [], at: 1 })).toThrow(TypeError);
    expect(() => EditLog.fromJSON({ base: [], steps: [[{ type: 'nope' }]], at: 0 })).toThrow(
      TypeError,
    );
  });

  it('keeps the last steps and folds older ones into where it starts', () => {
    const log = new EditLog();
    for (let i = 0; i < MAX_STEPS + 5; i++) stroke(log, i * 3);
    const last = log.doc;
    let undone = 0;
    while (log.undo()) undone++;
    expect(undone).toBe(MAX_STEPS);
    expect(log.doc.regions[0].parts.length).toBeGreaterThan(0);
    const back = EditLog.fromJSON(JSON.parse(JSON.stringify(log)));
    expect(back.doc).toEqual(log.doc);
    while (back.redo());
    expect(back.doc).toEqual(last);
  });

  it('goes to a document it passed, back or forward', () => {
    const log = new EditLog();
    stroke(log, 0);
    const one = log.doc;
    stroke(log, 20);
    stroke(log, 40);
    const three = log.doc;
    expect(log.goTo(one)).toBe(true);
    expect(log.doc).toBe(one);
    expect(log.canRedo).toBe(true);
    // Forward as well: what was undone and not drawn over.
    expect(log.goTo(three)).toBe(true);
    expect(log.doc).toBe(three);
    log.goTo(one);
    stroke(log, 60);
    const four = log.doc;
    expect(log.goTo(three)).toBe(false);
    expect(log.doc).toBe(four);
  });
});

describe('labels', () => {
  it('follow the rules of the renderer: covers, then focus, then the later background', () => {
    const doc = apply(EMPTY_DOC, [
      {
        type: 'put-region',
        region: {
          id: 'f',
          treatment: { kind: 'focus', strength: 1 },
          parts: [{ shape: box(0, 0, 60, 60), mode: 'add' }],
        },
      },
      {
        type: 'put-region',
        region: {
          id: 'b1',
          treatment: { kind: 'background', method: 'blur', strength: 1 },
          parts: [{ shape: box(30, 30, 60, 60), mode: 'add' }],
        },
      },
      {
        type: 'put-region',
        region: {
          id: 'b2',
          treatment: { kind: 'background', method: 'mosaic', strength: 1 },
          parts: [{ shape: box(70, 70, 30, 30), mode: 'add' }],
        },
      },
      {
        type: 'put-region',
        region: {
          id: 'c',
          treatment: { kind: 'cover', fill: 'inpaint' },
          parts: [{ shape: box(10, 10, 10, 10), mode: 'add' }],
        },
      },
    ]);
    const labels = new Labels({ width: 100, height: 100 });
    labels.update(doc);
    const at = (x: number, y: number) => labels.regions[labels.regionAt(x, y)]?.id ?? null;
    expect([at(15, 15), at(40, 40), at(65, 65), at(80, 80), at(95, 5)]).toEqual([
      'c',
      'f',
      'b1',
      'b2',
      null,
    ]);
  });

  it('show everything a cover hides, and hardly more, at any output size', () => {
    const source = { width: 3000, height: 2250 };
    const doc = apply(EMPTY_DOC, [
      ...paintEdits(EMPTY_DOC, black, box(1001, 703, 357, 121), 1),
      ...paintEdits(EMPTY_DOC, focus, box(1300, 600, 400, 400), 1),
      ...paintEdits(EMPTY_DOC, black, brush([400.3, 1500.8, 900, 1700], 37, 0), 1),
    ]);
    const labels = new Labels(source);
    // As large as the picture, and scaled to less and to more than the raster of the labels.
    for (const width of [3000, 1500, 2230, 400, 3000]) {
      const output = { width, height: Math.round((width * 3) / 4) };
      labels.update(doc, output);
      const renderer = new RegionRenderer(
        solid(output.width, output.height, [200, 200, 200]),
        source.width,
        source.height,
      );
      renderer.update(doc);
      const slot = renderer.slotOf('cover-000000');
      const label = 1 + labels.regions.findIndex((r) => r.id === 'cover-000000');
      const fx = output.width / labels.width;
      const fy = output.height / labels.height;
      const at = (x: number, y: number) =>
        renderer.owner[
          Math.min(output.height - 1, Math.max(0, Math.floor(y))) * output.width +
            Math.min(output.width - 1, Math.max(0, Math.floor(x)))
        ] === slot;
      let less = 0;
      let more = 0;
      // Raster pixels, and how far around them, for "hardly more".
      const near = 3 * Math.max(1, 1 / fx);
      for (let y = 0; y < labels.height; y++) {
        for (let x = 0; x < labels.width; x++) {
          const shown = labels.owner[y * labels.width + x] === label;
          const is = at((x + 0.5) * fx, (y + 0.5) * fy);
          if (is && !shown) less++;
          if (!shown || is) continue;
          const around = [-near, 0, near].some((dy) =>
            [-near, 0, near].some((dx) => at((x + 0.5 + dx) * fx, (y + 0.5 + dy) * fy)),
          );
          if (!around) more++;
        }
      }
      expect({ width, less, more }).toEqual({ width, less: 0, more: 0 });
    }
  });

  it('come out the same edited step by step as built at once', () => {
    const log = new EditLog();
    const labels = new Labels({ width: 640, height: 480 });
    const strokes: [typeof focus | typeof blur | typeof black, number][] = [
      [focus, 100],
      [blur, 140],
      [black, 300],
      [focus, 320],
    ];
    for (const [role, x] of strokes) {
      log.push(paintEdits(log.doc, role, brush([x, 100, x + 200, 300], 40, 0.5), 1));
      labels.update(log.doc);
    }
    log.push([{ type: 'erase', shape: brush([0, 200, 640, 200], 30, 0) }]);
    labels.update(log.doc);
    log.undo();
    labels.update(log.doc);
    const fresh = new Labels({ width: 640, height: 480 });
    fresh.update(EditLog.fromJSON(JSON.parse(JSON.stringify(log))).doc);
    expect(labels.owner).toEqual(fresh.owner);
  });

  it('stay right when a region before others goes away or changes places with them', () => {
    let doc = EMPTY_DOC;
    for (const [role, shape] of [
      [focus, box(0, 0, 120, 200)],
      [blur, box(140, 0, 100, 200)],
      [mosaic, box(260, 0, 100, 120)],
      [black, box(200, 80, 90, 60)],
    ] as const)
      doc = apply(doc, paintEdits(doc, role, shape, 1));
    const labels = new Labels({ width: 400, height: 200 });
    const same = (next: EditDoc) => {
      labels.update(next);
      const fresh = new Labels({ width: 400, height: 200 });
      fresh.update(next);
      expect(Buffer.compare(labels.owner, fresh.owner)).toBe(0);
      const counts = new Array(next.regions.length + 1).fill(0);
      for (const o of labels.owner) counts[o]++;
      expect(labels.counts()).toEqual(counts);
    };
    same(doc);
    const [a, b, c, d] = doc.regions;
    for (const regions of [[b, c, d], [a, b, c, d], [a, c, d], [c, a, d], [d, b, a, c], [d], []])
      same({ ...doc, regions });
  });

  it('say where they changed since asked last, around every pixel that did', () => {
    const log = new EditLog();
    const labels = new Labels({ width: 640, height: 480 });
    labels.update(log.doc);
    expect(labels.takeChanged()).toEqual(EMPTY_RECT);
    let drawn = labels.owner.slice();
    const steps: (() => void)[] = [
      () => log.push(paintEdits(log.doc, focus, brush([100, 100, 300, 120], 40, 0.5), 1)),
      () => log.push(paintEdits(log.doc, focus, brush([400, 300, 500, 320], 30, 0.5), 1)),
      () => log.push(paintEdits(log.doc, blur, box(0, 0, 640, 200), 1)),
      () => log.push([{ type: 'erase', shape: brush([0, 110, 640, 110], 20, 0) }]),
      () => log.undo(),
    ];
    for (const [i, step] of steps.entries()) {
      step();
      labels.update(log.doc);
      // Two updates between asks add up.
      if (i === 1) continue;
      const rect = labels.takeChanged();
      for (let p = 0; p < drawn.length; p++) {
        if (drawn[p] === labels.owner[p]) continue;
        const x = p % 640;
        const y = Math.floor(p / 640);
        expect(x >= rect.x0 && x < rect.x1 && y >= rect.y0 && y < rect.y1).toBe(true);
      }
      expect(labels.takeChanged()).toEqual(EMPTY_RECT);
      drawn = labels.owner.slice();
    }
  });

  it('give the unmarked part as a mask under focus, over the edges of other backgrounds', () => {
    const labels = new Labels({ width: 400, height: 200 });
    const doc0 = apply(EMPTY_DOC, paintEdits(EMPTY_DOC, focus, box(0, 0, 100, 200), 1));
    labels.update(apply(doc0, paintEdits(doc0, blur, box(100, 0, 100, 200), 1)));
    const rest = labels.unmarked(100);
    if (!rest) throw new Error('nothing unmarked');
    expect([rest.width, rest.height]).toEqual([100, 50]);
    expect(rest.data[25 * 100 + 10]).toBe(255); // focus decides there anyway
    expect(rest.data[25 * 100 + 35]).toBe(0); // another background region
    expect(rest.data[25 * 100 + 48]).toBe(255); // two pixels over its edge
    expect(rest.data[25 * 100 + 47]).toBe(0);
    expect(rest.data[25 * 100 + 90]).toBe(255);
    const doc = apply(
      EMPTY_DOC,
      paintEdits(EMPTY_DOC, blur, maskShape(1, 1, Uint8Array.of(255)), 1),
    );
    labels.update(doc);
    expect(labels.unmarked()).toBe(null);
  });

  it('stay within a few million pixels', () => {
    expect(labelSize(4000, 3000)).toEqual({ width: 2000, height: 1500 });
    expect(labelSize(300, 200)).toEqual({ width: 300, height: 200 });
    expect(labelSize(20000, 100)).toEqual({ width: 2048, height: 10 });
  });
});

describe('brush strokes', () => {
  /** Distance from the centre of pixel (x, y) to the nearest of the strokes' centre lines. */
  const distance = (strokes: readonly (readonly number[])[], x: number, y: number) => {
    let best = Infinity;
    for (const [ax, ay, bx, by] of strokes) {
      const l = (bx - ax) ** 2 + (by - ay) ** 2;
      const px = x + 0.5 - ax;
      const py = y + 0.5 - ay;
      const t = l ? Math.max(0, Math.min(1, (px * (bx - ax) + py * (by - ay)) / l)) : 0;
      best = Math.min(best, Math.hypot(px - t * (bx - ax), py - t * (by - ay)));
    }
    return best;
  };
  const strokesOf = (role: Parameters<typeof paintEdits>[1], strokes: number[][], r: number) =>
    strokes.reduce((doc, s) => apply(doc, paintEdits(doc, role, brush(s, r, 0.5), 1)), EMPTY_DOC);

  it('leave no seam beside each other and no faint ring over each other', () => {
    const [width, height] = [320, 200];
    const rand = random(5);
    const grain = solid(width, height, [0, 0, 0]);
    for (let p = 0; p < grain.data.length; p += 4) {
      for (let c = 0; c < 3; c++) grain.data[p + c] = rand() * 255;
    }
    const r = 16; // and a fade 8 wide: full out to 12 from a centre line
    const strokes = [
      [40, 60, 280, 60],
      [40, 92, 280, 92], // its outline touches the first one's
      [40, 60, 280, 60], // the first one again
      [160, 30, 160, 80], // across the first one, its soft edge over the first one's middle
    ];
    const renderer = new RegionRenderer(grain, width, height);
    renderer.update(strokesOf(blur, strokes, r));
    const full = new RegionRenderer(grain, width, height);
    full.update(apply(EMPTY_DOC, paintEdits(EMPTY_DOC, blur, box(0, 0, width, height), 1)));
    const slot = renderer.slotOf('background-blur');
    /** How far the result went from the picture to the blurred picture, where that shows. */
    const blended = (p: number) => {
      let best = 0;
      let share = 1;
      for (let c = 0; c < 3; c++) {
        const to = full.pixels.data[p * 4 + c] - grain.data[p * 4 + c];
        if (Math.abs(to) <= best) continue;
        best = Math.abs(to);
        share = (renderer.pixels.data[p * 4 + c] - grain.data[p * 4 + c]) / to;
      }
      return best >= 24 ? share : null;
    };
    let unmarked = 0;
    let faint = 0;
    let seam = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const d = distance(strokes, x, y);
        const p = y * width + x;
        if (d <= r - 0.05 && renderer.owner[p] !== slot) unmarked++;
        if (d <= r - 4 && (blended(p) ?? 1) < 0.99) faint++;
        // Between the two side by side, away from their ends.
        if (y === 76 && x >= 60 && x < 260 && (blended(p) ?? 1) < 0.7) seam++;
      }
    }
    expect({ unmarked, faint, seam }).toEqual({ unmarked: 0, faint: 0, seam: 0 });
  });

  it('of focus over background meet it at their outline, with nothing between for neither', () => {
    const [width, height] = [320, 200];
    const r = 16;
    const strokes = [[60, 100, 260, 100]];
    const everything = apply(EMPTY_DOC, paintEdits(EMPTY_DOC, blur, box(0, 0, width, height), 1));
    const doc = strokes.reduce(
      (d, s) => apply(d, paintEdits(d, focus, brush(s, r, 0.5), 1)),
      everything,
    );
    const renderer = new RegionRenderer(solid(width, height, [90, 120, 150]), width, height);
    renderer.update(doc);
    const labels = new Labels({ width, height });
    labels.update(doc);
    const slots = {
      focus: renderer.slotOf('focus'),
      background: renderer.slotOf('background-blur'),
    };
    const wrong = { renderer: 0, labels: 0 };
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const d = distance(strokes, x, y);
        if (Math.abs(d - r) < 0.05) continue;
        const inside = d < r;
        const owner = renderer.owner[y * width + x];
        if (owner !== (inside ? slots.focus : slots.background)) wrong.renderer++;
        const label = labels.regionAt(x, y);
        if (label !== doc.regions.findIndex((g) => g.id === (inside ? 'focus' : 'background-blur')))
          wrong.labels++;
      }
    }
    expect(wrong).toEqual({ renderer: 0, labels: 0 });
    expect(labels.unmarkedShare()).toBe(0);
  });

  it('cover what the outline swept, and the eraser takes all of that away', () => {
    const r = 16;
    const doc = strokesOf(black, [[60, 60, 200, 60]], r);
    const erased = apply(doc, [{ type: 'erase', shape: brush([130, 20, 130, 100], r, 0.5) }]);
    const labels = new Labels({ width: 260, height: 120 });
    for (const [name, now, strokes, gone] of [
      ['painted', doc, [[60, 60, 200, 60]], []],
      ['erased', erased, [[60, 60, 200, 60]], [[130, 20, 130, 100]]],
    ] as const) {
      labels.update(now);
      let less = 0;
      let more = 0;
      for (let y = 0; y < 120; y++) {
        for (let x = 0; x < 260; x++) {
          const inside = distance(strokes, x, y);
          const out = gone.length ? distance(gone, x, y) : Infinity;
          const hidden = labels.regionAt(x, y) >= 0;
          if (inside <= r - 0.05 && out >= r + 0.55 && !hidden) less++;
          if ((inside >= r + 0.55 || out <= r - 0.55) && hidden) more++;
        }
      }
      expect({ name, less, more }).toEqual({ name, less: 0, more: 0 });
    }
  });
});

describe('intake', () => {
  const png = encodePng(solid(4, 3, [1, 2, 3]));
  const text = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

  it('refuses what a browser cannot make a picture of, in one line', () => {
    const refused = (bytes: Uint8Array, name = 'a.png') => {
      const result = intake(bytes, name);
      return result.ok ? null : result.message;
    };
    expect(refused(new Uint8Array(0))).toBe('空文件');
    expect(refused(text('hello'))).toBe('不是图片');
    expect(refused(text('<svg xmlns="x"></svg>'))).toMatch(/^不支持 SVG/);
    expect(refused(png.subarray(0, 40))).toBe('PNG 文件不完整');
    const huge = Uint8Array.from(png);
    new DataView(huge.buffer, huge.byteOffset).setUint32(16, 70000);
    expect(refused(huge)).toMatch(/^图太大：70000×3/);
    expect(decodeFailure('heic', text('x'))).toMatch(/^这个浏览器打不开 HEIC/);
    expect(decodeFailure('png', png)).toBe('PNG 数据损坏，无法解码');
  });

  it('notes what does not match, and goes on', () => {
    const result = intake(png, '照片.JPG');
    expect(result.ok && result.notes).toEqual(['扩展名是 .jpg，内容是 PNG，按 PNG 打开']);
    expect(intake(png, '照片').ok).toBe(true);
    const gif = text('GIF89a\x40\x01\xc8\x00\x00\x00\x00;');
    const read = intake(gif, 'a.gif');
    expect(read.ok && read.size).toEqual({ width: 320, height: 200 });
  });

  it('decodes large pictures smaller', () => {
    expect(decodeSize(4000, 3000)).toEqual({ width: 4000, height: 3000 });
    const { width, height } = decodeSize(8000, 6000);
    expect(width * height).toBeLessThanOrEqual(16e6);
    expect(width / height).toBeCloseTo(4 / 3, 2);
  });
});

describe('format', () => {
  it('never shows a size over the limit as the limit, or under it as over', () => {
    expect(amount(97_612, 100_000)).toBe('97.6');
    expect(amount(99_980, 100_000)).toBe('99.9');
    expect(amount(100_000, 100_000)).toBe('100.0');
    expect(amount(100_020, 100_000)).toBe('100.1');
    expect(amount(1_234_567, 2_000_000)).toBe('1.23');
  });

  it('names files, limits and shares', () => {
    expect(exportName('合照.jpg', 200_000)).toBe('合照-200KB.jpg');
    expect(exportName('scan.final.PNG', 1_500_000)).toBe('scan.final-1.5MB.jpg');
    expect(exportName('.png', 50_000)).toBe('图片-50KB.jpg');
    expect(limitAmount(100_000)).toBe('100');
    expect(sizeLabel(512)).toBe('512 字节');
    expect(sizeLabel(150_000)).toBe('150 KB');
    expect(share(3, 1000)).toBe('<1%');
    expect(share(0, 1000)).toBe('0%');
    expect(share(91, 1000)).toBe('9%');
  });

  it('reads a limit typed by hand', () => {
    expect(parseLimit('150')).toBe(150_000);
    expect(parseLimit(' 1.5 MB ')).toBe(1_500_000);
    expect(parseLimit('80k')).toBe(80_000);
    expect(parseLimit('0.5')).toBe(null);
    expect(parseLimit('abc')).toBe(null);
    expect(parseLimit('')).toBe(null);
  });
});

describe('matte', () => {
  const SKIN = [200, 150, 120];
  const SKY = [40, 60, 200];
  /** A mask and a picture of `size` x `size`, from (mask value, colour) per pixel. */
  const scene = (size: number, paint: (x: number, y: number) => [number, number[]]) => {
    const mask = new Uint8Array(size * size);
    const data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const [m, rgb] = paint(x, y);
        const i = y * size + x;
        mask[i] = m;
        data.set([...rgb, 255], i * 4);
      }
    return { mask, picture: { width: size, height: size, data } };
  };
  const inside = (x: number, y: number, x0: number, y0: number, x1: number, y1: number) =>
    x >= x0 && x < x1 && y >= y0 && y < y1;

  it('softens: haze goes, the subject is fully in, a smooth step between', () => {
    expect([...soften(Uint8Array.of(0, 60, 64, 128, 191, 255))]).toEqual([0, 0, 0, 129, 255, 255]);
  });

  it('fills an enclosed hole with the colours of the subject, and its soft rim', () => {
    const { mask, picture } = scene(100, (x, y) => {
      if (inside(x, y, 45, 45, 55, 55)) return [40, SKIN];
      if (inside(x, y, 43, 43, 57, 57)) return [200, SKIN];
      return inside(x, y, 20, 20, 80, 80) ? [255, SKIN] : [0, SKY];
    });
    const out = tidy(mask, picture);
    expect(out[50 * 100 + 50]).toBe(255);
    expect(out[43 * 100 + 43]).toBe(255);
    expect(out[10 * 100 + 10]).toBe(0);
    expect(mask[50 * 100 + 50]).toBe(40);
  });

  it('keeps a hole showing the background, one reaching the edge, and one too large', () => {
    const { mask, picture } = scene(100, (x, y) => {
      if (inside(x, y, 30, 30, 38, 38)) return [0, SKY];
      if (inside(x, y, 0, 60, 5, 66)) return [0, SKIN];
      if (inside(x, y, 50, 50, 62, 62)) return [0, SKIN];
      return x < 80 ? [255, SKIN] : [0, SKY];
    });
    expect(tidy(mask, picture)).toEqual(mask);
  });

  it('keeps the cells of a net of the subject', () => {
    const { mask, picture } = scene(100, (x, y) => {
      if (!inside(x, y, 10, 10, 90, 90)) return [0, SKY];
      const cell = inside(x, y, 30, 30, 72, 72) && (x - 30) % 7 !== 0 && (y - 30) % 7 !== 0;
      return [cell ? 0 : 255, SKIN];
    });
    expect(tidy(mask, picture)).toEqual(mask);
  });

  it('drops a speck far from the subject with the colours of the background, and its fringe', () => {
    const { mask, picture } = scene(100, (x, y) => {
      if (inside(x, y, 88, 88, 92, 92)) return [255, SKY];
      if (inside(x, y, 87, 87, 93, 93)) return [60, SKY];
      return inside(x, y, 10, 10, 50, 50) ? [255, SKIN] : [0, SKY];
    });
    const out = tidy(mask, picture);
    expect(out[90 * 100 + 90]).toBe(0);
    expect(out[87 * 100 + 87]).toBe(0);
    expect(out[30 * 100 + 30]).toBe(255);
  });

  it('keeps a speck near the subject, and a far one with the colours of the subject', () => {
    const { mask, picture } = scene(100, (x, y) => {
      if (inside(x, y, 52, 20, 55, 23)) return [255, SKY];
      if (inside(x, y, 88, 88, 92, 92)) return [255, SKIN];
      return inside(x, y, 10, 10, 50, 50) ? [255, SKIN] : [0, SKY];
    });
    expect(tidy(mask, picture)).toEqual(mask);
  });

  it('measures the distance to a speck in the picture, not in the squashed mask', () => {
    // 30 mask pixels to the side of the subject: far in a square picture; near in one ten times
    // taller than wide, squashed into the same square mask (a gap of 5 picture pixels either way).
    const { mask, picture } = scene(100, (x, y) => {
      if (inside(x, y, 80, 20, 83, 23)) return [255, SKY];
      return inside(x, y, 10, 10, 50, 50) ? [255, SKIN] : [0, SKY];
    });
    expect(tidy(mask, picture)[21 * 100 + 81]).toBe(0);
    expect(tidy(mask, picture, { x: 0.1, y: 10 })[21 * 100 + 81]).toBe(255);
  });

  it('leaves a mask with nothing or everything in it alone, and refuses a mismatch', () => {
    for (const value of [0, 255]) {
      const { mask, picture } = scene(20, () => [value, SKIN]);
      expect(tidy(mask, picture)).toEqual(mask);
    }
    const { picture } = scene(20, () => [0, SKIN]);
    expect(() => tidy(new Uint8Array(10), picture)).toThrow(RangeError);
    expect(OWNED).toBe(128);
  });
});
