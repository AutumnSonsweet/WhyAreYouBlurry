import { describe, expect, it } from 'vitest';
import { fitToBudget, newFitState } from '../../src/budget/fit.ts';
import { decodeJpeg } from '../../src/cli/decode.ts';
import type { RgbaImage } from '../../src/image.ts';
import { JpegCodec, type Subsampling } from '../../src/jpeg/codec.ts';
import { psnr, psnrRgb, toLuma } from '../../src/metrics.ts';
import { maxDifference, random, solid, syntheticPhoto } from '../helpers.ts';

function fitted(image: RgbaImage, budget: number, subsampling: Subsampling = '420') {
  const codec = new JpegCodec(image, { subsampling });
  const result = fitToBudget(codec, budget, newFitState());
  return { codec, result };
}

/**
 * The limit is used up to the slack, or the result is saturated, and then ten times the limit
 * gives nothing that would have fitted and looks better.
 */
function expectUsedUp(image: RgbaImage, budget: number, subsampling: Subsampling = '420') {
  const { codec, result } = fitted(image, budget, subsampling);
  if (!result.ok) throw new Error(result.reason);
  const size = result.encoded.bytes.length;
  expect(size).toBeLessThanOrEqual(budget);
  if (!result.saturated) {
    expect(budget - size).toBeLessThanOrEqual(Math.max(200, budget * 0.01));
    return;
  }
  const source = toLuma(image);
  const more = fitted(image, budget * 10, subsampling);
  if (!more.result.ok) throw new Error(more.result.reason);
  if (more.result.encoded.bytes.length > budget) return;
  expect(psnr(source, toLuma(more.codec.reconstruct(more.result.plan)))).toBeLessThanOrEqual(
    psnr(source, toLuma(codec.reconstruct(result.plan))) + 0.5,
  );
}

describe('JpegCodec', () => {
  it.each(['420', '444'] as const)(
    'writes files libjpeg-turbo decodes as predicted (%s)',
    async (subsampling) => {
      const image = syntheticPhoto(203, 149, 5);
      const { codec, result } = fitted(image, 9000, subsampling);
      if (!result.ok) throw new Error(result.reason);
      const decoded = await decodeJpeg(result.encoded.bytes);
      expect([decoded.width, decoded.height]).toEqual([203, 149]);
      const own = codec.reconstruct(result.plan);
      // Decoders differ in the rounding of the inverse transform and the colour conversion.
      expect(psnrRgb(own, decoded)).toBeGreaterThan(45);
      expect(maxDifference(own, decoded)).toBeLessThanOrEqual(6);
      expect(psnr(toLuma(image), toLuma(decoded))).toBeGreaterThan(24);
    },
  );

  it('gets better as the limit grows', () => {
    const image = syntheticPhoto(160, 120, 2);
    const source = toLuma(image);
    let previous = 0;
    for (const budget of [2500, 5000, 10000, 20000]) {
      const { codec, result } = fitted(image, budget);
      if (!result.ok) throw new Error(result.reason);
      const quality = psnr(source, toLuma(codec.reconstruct(result.plan)));
      expect(quality).toBeGreaterThan(previous);
      previous = quality;
    }
  });

  it('moves quality to where the weight is', () => {
    const image = syntheticPhoto(320, 240, 4);
    const source = toLuma(image);
    const mask = new Uint8Array(320 * 240);
    for (let y = 80; y < 160; y++) mask.fill(1, y * 320 + 100, y * 320 + 220);
    const measure = (weight: number) => {
      const codec = new JpegCodec(image);
      const weights = new Float32Array(codec.cellsX * codec.cellsY).fill(1);
      for (let cy = 10; cy < 20; cy++)
        weights.fill(weight, cy * codec.cellsX + 13, cy * codec.cellsX + 27);
      codec.setWeights(weights);
      const result = fitToBudget(codec, 12000, newFitState());
      if (!result.ok) throw new Error(result.reason);
      const luma = toLuma(codec.reconstruct(result.plan));
      const outside = mask.map((v) => 1 - v);
      return { inside: psnr(source, luma, mask), outside: psnr(source, luma, outside) };
    };
    const even = measure(1);
    const favoured = measure(16);
    expect(favoured.inside).toBeGreaterThan(even.inside + 2);
    expect(favoured.outside).toBeLessThan(even.outside);
  });

  it('reports bits per cell that add up to the plan', () => {
    const { codec, result } = fitted(syntheticPhoto(100, 60, 9), 4000);
    if (!result.ok) throw new Error(result.reason);
    const total = codec.bitsPerCell(result.plan).reduce((a, b) => a + b, 0);
    // Padding blocks beyond the right and bottom edge are in the plan but belong to no cell.
    expect(total).toBeLessThanOrEqual(result.plan.bits + 1e-3);
    expect(total).toBeGreaterThan(result.plan.bits * 0.8);
  });

  it('after refresh(), is within 0.3 dB of a fresh codec on the changed image', () => {
    const image = syntheticPhoto(128, 96, 6);
    const codec = new JpegCodec(image);
    const state = newFitState();
    fitToBudget(codec, 5000, state);
    for (let y = 20; y < 50; y++) {
      for (let x = 30; x < 70; x++) image.data.fill(200, (y * 128 + x) * 4, (y * 128 + x) * 4 + 3);
    }
    codec.refresh({ x0: 30, y0: 20, x1: 70, y1: 50 });
    const updated = fitToBudget(codec, 5000, state);
    const fresh = fitted(image, 5000);
    if (!updated.ok || !fresh.result.ok) throw new Error('fit failed');
    const a = toLuma(codec.reconstruct(updated.plan));
    const b = toLuma(fresh.codec.reconstruct(fresh.result.plan));
    const source = toLuma(image);
    expect(Math.abs(psnr(source, a) - psnr(source, b))).toBeLessThan(0.3);
  });

  it('after refresh(), plans and sketches exactly as a codec made on the changed image', () => {
    // 36 x 33 MCUs: large enough to be sketched from a sample.
    const image = syntheticPhoto(576, 528, 8);
    const codec = new JpegCodec(image);
    const calibration = codec.encode(codec.plan(8, 200_000));
    codec.adopt(calibration);
    const weights = new Float32Array(codec.cellsX * codec.cellsY).fill(1);
    weights.fill(9, 20 * codec.cellsX, 30 * codec.cellsX);
    codec.setWeights(weights);
    const ask = (c: JpegCodec) =>
      [6, 8, 10].flatMap((setting) =>
        [60_000, 150_000].map((target) => {
          const sketch = c.sketch(setting, target);
          const plan = c.plan(setting, target);
          return { sketch, bits: plan.bits, tier: plan.tier, dc: plan.dc };
        }),
      );
    ask(codec); // fill tiers of three tables, then change the pixels under them
    for (let y = 100; y < 300; y++) {
      for (let x = 50; x < 400; x++) image.data.fill(90, (y * 576 + x) * 4, (y * 576 + x) * 4 + 3);
    }
    codec.refresh({ x0: 50, y0: 100, x1: 400, y1: 300 });
    const fresh = new JpegCodec({ ...image, data: image.data.slice() });
    fresh.adopt(calibration);
    fresh.setWeights(weights);
    expect(ask(codec)).toEqual(ask(fresh));
  });

  it('sketches what a plan would give from a sample of the blocks', () => {
    const codec = new JpegCodec(syntheticPhoto(640, 480, 3));
    codec.adopt(codec.encode(codec.plan(8, 150_000)));
    for (const setting of [5, 8, 11]) {
      for (const target of [50_000, 150_000]) {
        const sketch = codec.sketch(setting, target);
        const plan = codec.plan(setting, target);
        expect(sketch.starved).toBe(plan.starved);
        if (plan.starved) continue;
        expect(Math.abs(sketch.bits / plan.bits - 1)).toBeLessThan(0.02);
        expect(Math.abs(sketch.distortion / plan.distortion - 1)).toBeLessThan(0.05);
      }
    }
    // A small image is sketched from all its blocks: the sketch is the plan.
    const small = new JpegCodec(syntheticPhoto(200, 150, 3));
    const plan = small.plan(8, 20_000);
    expect(small.sketch(8, 20_000)).toMatchObject({
      bits: plan.bits,
      distortion: plan.distortion,
      saturated: plan.saturated,
      starved: plan.starved,
    });
  });

  it('plans within the target, the same plan every time', () => {
    const codec = new JpegCodec(syntheticPhoto(300, 200, 11));
    for (const target of [3000, 20_000, 80_000]) {
      const plan = codec.plan(9, target);
      if (!plan.starved) expect(plan.bits).toBeLessThanOrEqual(target);
      if (!plan.saturated && !plan.starved) expect(plan.bits).toBeGreaterThan(target * 0.99);
      const again = codec.plan(9, target);
      expect([again.bits, again.tier, again.dc]).toEqual([plan.bits, plan.tier, plan.dc]);
    }
  });
});

describe('fitToBudget', () => {
  it('never exceeds the limit and leaves little unused', () => {
    const rand = random(42);
    for (let i = 0; i < 24; i++) {
      const width = 16 + Math.floor(rand() * 300);
      const height = 16 + Math.floor(rand() * 300);
      const image = syntheticPhoto(width, height, i);
      const budget = Math.round(600 + rand() ** 2 * width * height * 0.5);
      const subsampling = i % 3 === 0 ? '444' : '420';
      const { result } = fitted(image, budget, subsampling);
      if (!result.ok) {
        expect(result.reason).toBe('below-minimum');
        if (result.reason === 'below-minimum') expect(result.minBytes).toBeGreaterThan(budget);
        continue;
      }
      expectUsedUp(image, budget, subsampling);
    }
  });

  it('fills the limit even when every block is the same', () => {
    // One 8x8 pattern tiled: every block changes tier at the same multiplier.
    const image = syntheticPhoto(8, 8, 3);
    const tiled = solid(256, 256, [0, 0, 0]);
    for (let y = 0; y < 256; y++) {
      for (let x = 0; x < 256; x++) {
        const from = ((y & 7) * 8 + (x & 7)) * 4;
        tiled.data.set(image.data.subarray(from, from + 4), (y * 256 + x) * 4);
      }
    }
    for (const budget of [3000, 4500, 7000]) expectUsedUp(tiled, budget);
  });

  it('says so when the limit is below the smallest file, without a grey picture', async () => {
    const image = syntheticPhoto(400, 300, 8);
    const { result } = fitted(image, 700);
    expect(result.ok).toBe(false);
    if (result.ok || result.reason !== 'below-minimum') return;
    expect(result.minBytes).toBeGreaterThan(700);
    // The smallest file is a real, if poor, picture: it can be produced at exactly that size.
    const again = fitted(image, result.minBytes);
    if (!again.result.ok) throw new Error('minimum is not reachable');
    const decoded = await decodeJpeg(again.result.encoded.bytes);
    expect(psnr(toLuma(image), toLuma(decoded))).toBeGreaterThan(15);
  });

  it.each([0, -5, Number.NaN, Infinity])('rejects a limit of %s', (budget) => {
    const { result } = fitted(solid(8, 8, [9, 9, 9]), budget);
    expect(result).toEqual({ ok: false, reason: 'invalid-budget' });
  });

  it('stops at the best possible file when the limit is generous', async () => {
    const image = syntheticPhoto(64, 48, 12);
    const { result } = fitted(image, 5_000_000, '444');
    if (!result.ok) throw new Error(result.reason);
    expect(result.saturated).toBe(true);
    const decoded = await decodeJpeg(result.encoded.bytes);
    expect(psnrRgb(image, decoded)).toBeGreaterThan(48);
  });

  it.each([
    [1, 1],
    [1, 37],
    [37, 1],
    [7, 9],
    [17, 33],
    [16, 16],
  ])('handles a %dx%d image', async (width, height) => {
    for (const subsampling of ['420', '444'] as const) {
      const image = syntheticPhoto(width, height, width * 100 + height);
      const { codec, result } = fitted(image, 2000, subsampling);
      if (!result.ok) throw new Error(result.reason);
      const decoded = await decodeJpeg(result.encoded.bytes);
      expect([decoded.width, decoded.height]).toEqual([width, height]);
      expect(maxDifference(codec.reconstruct(result.plan), decoded)).toBeLessThanOrEqual(6);
    }
  });

  it.each([
    ['black', [0, 0, 0]],
    ['white', [255, 255, 255]],
    ['grey', [128, 128, 128]],
    ['red', [255, 0, 0]],
  ])('encodes a flat %s image exactly and cheaply', async (_name, colour) => {
    const image = solid(120, 80, colour as number[]);
    const { result } = fitted(image, 50_000);
    if (!result.ok) throw new Error(result.reason);
    expect(result.encoded.bytes.length).toBeLessThan(1000);
    const decoded = await decodeJpeg(result.encoded.bytes);
    expect(maxDifference(image, decoded)).toBeLessThanOrEqual(2);
  });
});
