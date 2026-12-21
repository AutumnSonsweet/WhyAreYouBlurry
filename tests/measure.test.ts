import { describe, expect, it } from 'vitest';
import { createImage, type RgbaImage } from '../src/image.ts';
import {
  blockiness,
  colourShift,
  deltaE2000,
  psnr,
  srgbToLab,
  ssim,
  toLuma,
} from '../src/metrics.ts';
import { AreaResize, resize } from '../src/resize.ts';
import { random, solid, syntheticPhoto } from './helpers.ts';

describe('metrics', () => {
  it('computes PSNR, with and without a mask', () => {
    const a = Float32Array.from([10, 20, 30, 40]);
    const b = Float32Array.from([10, 20, 30, 50]);
    expect(psnr(a, a)).toBe(Infinity);
    expect(psnr(a, b)).toBeCloseTo(10 * Math.log10((255 * 255 * 4) / 100), 6);
    expect(psnr(a, b, [1, 1, 1, 0])).toBe(Infinity);
    expect(psnr(a, b, [0, 0, 0, 0])).toBeNaN();
  });

  it('scores SSIM 1 for identical images and less for a noisy copy', () => {
    const image = toLuma(syntheticPhoto(64, 48, 2));
    const rand = random(1);
    const noisy = image.map((v) => v + (rand() - 0.5) * 40);
    expect(ssim(image, image, 64, 48)).toBeCloseTo(1, 6);
    const score = ssim(image, noisy, 64, 48);
    expect(score).toBeLessThan(0.95);
    expect(score).toBeGreaterThan(0);
  });

  it('matches published CIEDE2000 values', () => {
    // From the test data of Sharma, Wu and Dalal (2005).
    expect(deltaE2000([50, 2.6772, -79.7751], [50, 0, -82.7485])).toBeCloseTo(2.0425, 4);
    expect(deltaE2000([50, 3.1571, -77.2803], [50, 0, -82.7485])).toBeCloseTo(2.8615, 4);
    expect(deltaE2000([50, 2.5, 0], [73, 25, -18])).toBeCloseTo(27.1492, 4);
    expect(deltaE2000([50, 2.5, 0], [50, 0, -2.5])).toBeCloseTo(4.3065, 4);
    expect(deltaE2000([60.2574, -34.0099, 36.2677], [60.4626, -34.1751, 39.4387])).toBeCloseTo(
      1.2644,
      4,
    );
  });

  it('converts sRGB to Lab', () => {
    const [l, a, b] = srgbToLab(255, 255, 255);
    expect(l).toBeCloseTo(100, 1);
    expect(a).toBeCloseTo(0, 1);
    expect(b).toBeCloseTo(0, 1);
    const red = srgbToLab(255, 0, 0);
    expect(red[0]).toBeCloseTo(53.24, 1);
    expect(red[1]).toBeCloseTo(80.09, 1);
    expect(red[2]).toBeCloseTo(67.2, 1);
  });

  it('sees a tinted patch as colour shift and ignores fine noise', () => {
    const image = solid(64, 64, [200, 160, 140]);
    const tinted = solid(64, 64, [200, 160, 140]);
    for (let y = 16; y < 32; y++) {
      for (let x = 16; x < 32; x++) tinted.data.set([200, 175, 140], (y * 64 + x) * 4);
    }
    const shift = colourShift(image, tinted);
    expect(shift.p95).toBeGreaterThan(5);
    expect(shift.mean).toBeGreaterThan(0.2);
    const noisy = solid(64, 64, [200, 160, 140]);
    for (let i = 0; i < 64 * 64; i++) noisy.data[i * 4 + 1] += i % 2 ? 6 : -6;
    expect(colourShift(image, noisy).p95).toBeLessThan(0.5);
  });

  it('scores a photograph near 1 for blockiness and a tiled image far above', () => {
    const photo = toLuma(syntheticPhoto(160, 120, 6));
    expect(blockiness(photo, 160, 120)).toBeLessThan(1.3);
    const tiles = createImage(160, 120);
    const rand = random(8);
    const levels = Array.from({ length: 20 * 15 }, () => rand() * 255);
    for (let y = 0; y < 120; y++) {
      for (let x = 0; x < 160; x++)
        tiles.data.fill(levels[(y >> 3) * 20 + (x >> 3)], (y * 160 + x) * 4, (y * 160 + x) * 4 + 3);
    }
    expect(blockiness(toLuma(tiles), 160, 120)).toBeGreaterThan(20);
    // A flat image is not tiled.
    expect(blockiness(toLuma(solid(64, 64, [9, 9, 9])), 64, 64)).toBe(1);
  });
});

describe('resize', () => {
  it('keeps flat colour flat and the mean of an image', () => {
    const flat = resize(solid(100, 70, [10, 200, 90]), 37, 23);
    expect([flat.width, flat.height]).toEqual([37, 23]);
    for (let p = 0; p < flat.data.length; p += 4) {
      expect([...flat.data.subarray(p, p + 4)]).toEqual([10, 200, 90, 255]);
    }
    const photo = syntheticPhoto(300, 200, 3);
    const mean = (data: ArrayLike<number>) => {
      let sum = 0;
      for (let p = 0; p < data.length; p += 4) sum += data[p];
      return sum / (data.length / 4);
    };
    expect(mean(resize(photo, 120, 80).data)).toBeCloseTo(mean(photo.data), 0);
  });

  it('does not alias when shrinking: fine stripes become their average', () => {
    const stripes = createImage(256, 16);
    for (let i = 0; i < 256 * 16; i++)
      stripes.data.set(i % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255], i * 4);
    const small = resize(stripes, 32, 2);
    for (let p = 0; p < small.data.length; p += 4)
      expect(Math.abs(small.data[p] - 127.5)).toBeLessThan(8);
  });

  it('comes back close to the original after shrinking a smooth image and enlarging it again', () => {
    const smooth = createImage(128, 96);
    for (let y = 0; y < 96; y++) {
      for (let x = 0; x < 128; x++) {
        const v = 128 + 80 * Math.sin(x / 15) * Math.cos(y / 11);
        smooth.data.set([v, 255 - v, v / 2, 255], (y * 128 + x) * 4);
      }
    }
    const back = resize(resize(smooth, 64, 48), 128, 96);
    expect(psnr(toLuma(smooth), toLuma(back))).toBeGreaterThan(40);
  });

  it('returns a copy at the same size and refuses empty sizes', () => {
    const photo = syntheticPhoto(20, 10, 1);
    const copy = resize(photo, 20, 10);
    expect(copy.data).toEqual(new Uint8ClampedArray(photo.data));
    expect(copy.data).not.toBe(photo.data);
    expect(() => resize(photo, 0, 10)).toThrow(RangeError);
    expect([resize(photo, 1, 1).width, resize(solid(1, 1, [5, 6, 7]), 9, 4).data[0]]).toEqual([
      1, 5,
    ]);
  });
});

// How the subject models' input is made: plain arithmetic on the picture's pixels, so that every
// browser feeds a model the same numbers.
describe('AreaResize', () => {
  const resized = (image: RgbaImage, width: number, height: number, band = image.height) => {
    const area = new AreaResize(image.width, image.height, width, height);
    const row = image.width * 4;
    for (let y = 0; y < image.height; y += band)
      area.add(image.data.subarray(y * row, Math.min(image.height, y + band) * row));
    return area.finish();
  };
  const reds = (values: number[]) => {
    const image = createImage(values.length, 1);
    for (const [i, v] of values.entries()) image.data.set([v, 0, 0, 255], i * 4);
    return image;
  };
  const redsOf = (image: RgbaImage) => [...image.data].filter((_, i) => i % 4 === 0);

  /** Each output pixel straight from the definition: the input under it, weighed by overlap. */
  function reference(image: RgbaImage, width: number, height: number): Uint8ClampedArray {
    const out = new Uint8ClampedArray(width * height * 4);
    const overlap = (j: number, i: number, from: number, to: number) =>
      Math.max(0, Math.min((j + 1) * to, (i + 1) * from) - Math.max(j * to, i * from));
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const sums = [0, 0, 0];
        const xs = [
          Math.floor((x * image.width) / width),
          Math.ceil(((x + 1) * image.width) / width),
        ];
        const ys = [
          Math.floor((y * image.height) / height),
          Math.ceil(((y + 1) * image.height) / height),
        ];
        for (let j = ys[0]; j < ys[1]; j++) {
          for (let i = xs[0]; i < xs[1]; i++) {
            const a = overlap(i, x, image.width, width) * overlap(j, y, image.height, height);
            for (let c = 0; c < 3; c++) sums[c] += a * image.data[(j * image.width + i) * 4 + c];
          }
        }
        const o = (y * width + x) * 4;
        for (let c = 0; c < 3; c++) out[o + c] = sums[c] / (image.width * image.height);
        out[o + 3] = 255;
      }
    }
    return out;
  }

  it('averages the input under each output pixel, by how much of it is covered', () => {
    expect(redsOf(resized(reds([0, 90, 180]), 2, 1))).toEqual([30, 150]);
    expect(redsOf(resized(reds([0, 90]), 3, 1))).toEqual([0, 45, 90]);
    expect(redsOf(resized(reds([10, 20, 30, 40, 50, 60]), 2, 1))).toEqual([20, 50]);
    const square = createImage(2, 2);
    square.data.set([0, 10, 20, 7, 40, 50, 60, 7, 80, 90, 100, 7, 120, 130, 140, 7]);
    expect([...resized(square, 1, 1).data]).toEqual([60, 70, 80, 255]);
  });

  it('gives the same bytes whatever the bands the rows come in, as the definition does', () => {
    for (const [from, to] of [
      [
        [1600, 1280],
        [512, 512],
      ],
      [
        [403, 301],
        [128, 128],
      ],
      [
        [37, 23],
        [64, 64],
      ],
      [
        [1, 1],
        [3, 2],
      ],
    ] as const) {
      const photo = syntheticPhoto(from[0], from[1], 4);
      const whole = resized(photo, to[0], to[1]);
      expect(whole.data).toEqual(reference(photo, to[0], to[1]));
      for (const band of [1, 7, 300])
        expect(resized(photo, to[0], to[1], band).data).toEqual(whole.data);
    }
  });

  it('refuses rows that do not fit, a result before all rows are in, and empty sizes', () => {
    const area = new AreaResize(4, 2, 2, 1);
    expect(() => area.add(new Uint8Array(4 * 4 * 3))).toThrow(RangeError);
    expect(() => area.add(new Uint8Array(5))).toThrow(RangeError);
    area.add(new Uint8Array(4 * 4));
    expect(() => area.finish()).toThrow(RangeError);
    expect(() => new AreaResize(4, 2, 0, 1)).toThrow(RangeError);
  });
});
