import { describe, expect, it } from 'vitest';
import { fdct8x8, idct8x8 } from '../../src/jpeg/dct.ts';
import { buildCodes, buildOptimalSpec } from '../../src/jpeg/huffman.ts';
import { referenceShape, STD_HUFFMAN, scaledTable, ZIGZAG } from '../../src/jpeg/tables.ts';
import * as trellis from '../../src/jpeg/trellis.ts';
import { random } from '../helpers.ts';

describe('tables', () => {
  it('zigzag visits every coefficient once', () => {
    expect([...ZIGZAG].sort((a, b) => a - b)).toEqual(Array.from({ length: 64 }, (_, i) => i));
  });

  it('Annex K Huffman tables are complete and prefix-free', () => {
    for (const spec of STD_HUFFMAN) {
      expect(spec.bits.reduce((a, b) => a + b, 0)).toBe(spec.vals.length);
      expect(new Set(spec.vals).size).toBe(spec.vals.length);
      const kraft = spec.bits.reduce((sum, n, i) => sum + n / 2 ** (i + 1), 0);
      expect(kraft).toBeLessThan(1); // the all-ones code is left out
    }
    expect(STD_HUFFMAN[2].vals.length).toBe(162);
    expect(STD_HUFFMAN[3].vals.length).toBe(162);
  });

  it('keeps table entries in 1..255 and holds the DC entry at its cap', () => {
    const [luma] = referenceShape(0.5);
    const coarse = scaledTable(luma, 50, 16);
    expect(Math.max(...coarse)).toBe(255);
    expect(coarse[0]).toBe(16);
    expect(Math.min(...scaledTable(luma, 0.001, 255))).toBe(1);
  });
});

describe('dct', () => {
  it('matches the textbook transform', () => {
    const rand = random(7);
    const block = Float32Array.from({ length: 64 }, () => rand() * 255 - 128);
    const expected = new Float32Array(64);
    for (let v = 0; v < 8; v++) {
      for (let u = 0; u < 8; u++) {
        let sum = 0;
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) {
            sum +=
              block[y * 8 + x] *
              Math.cos(((2 * x + 1) * u * Math.PI) / 16) *
              Math.cos(((2 * y + 1) * v * Math.PI) / 16);
          }
        }
        expected[v * 8 + u] = (sum * (u ? 1 : Math.SQRT1_2) * (v ? 1 : Math.SQRT1_2)) / 4;
      }
    }
    const coef = new Float32Array(64);
    fdct8x8(block.slice(), coef, 0);
    for (let k = 0; k < 64; k++) expect(coef[k]).toBeCloseTo(expected[ZIGZAG[k]], 2);
    const back = new Float32Array(64);
    idct8x8(coef, 0, back);
    for (let i = 0; i < 64; i++) expect(back[i]).toBeCloseTo(block[i], 2);
  });
});

describe('huffman', () => {
  const lengths = (counts: number[]) => {
    const padded = Object.assign(new Array(256).fill(0), counts);
    const spec = buildOptimalSpec(padded);
    return { spec, len: buildCodes(spec).len };
  };

  it('gives a lone symbol a one-bit code', () => {
    const { spec, len } = lengths([0, 0, 9]);
    expect(spec.vals).toEqual([2]);
    expect(len[2]).toBe(1);
  });

  it('never exceeds 16 bits and never uses the all-ones code', () => {
    // Fibonacci-like counts make the unrestricted tree as deep as it can be.
    const counts: number[] = [1, 1];
    for (let i = 2; i < 40; i++) counts.push(counts[i - 1] + counts[i - 2]);
    const { spec, len } = lengths(counts);
    expect(Math.max(...len)).toBeLessThanOrEqual(16);
    expect(spec.vals.length).toBe(40);
    const { code } = buildCodes(spec);
    for (const symbol of spec.vals) expect(code[symbol]).not.toBe((1 << len[symbol]) - 1);
    const kraft = spec.vals.reduce((sum, s) => sum + 1 / 2 ** len[s], 0);
    expect(kraft).toBeLessThan(1);
  });

  it('gives frequent symbols codes no longer than rare ones', () => {
    const rand = random(3);
    const counts = Array.from({ length: 256 }, () => Math.floor(rand() ** 4 * 10000));
    const { len } = lengths(counts);
    for (let a = 0; a < 256; a++) {
      for (let b = 0; b < 256; b++) {
        if (counts[a] > counts[b] && counts[b] > 0) expect(len[a]).toBeLessThanOrEqual(len[b]);
      }
    }
  });
});

describe('trellis', () => {
  const cost = new Float32Array(256).fill(8);
  cost[0x00] = 2;
  const invQ = new Float32Array(64).fill(1 / 10);
  const u = new Float32Array(64).fill(1);
  const block = () => {
    const rand = random(11);
    return Float32Array.from({ length: 64 }, (_, k) => (rand() - 0.5) * (400 / (k + 1)));
  };

  it('rounds plainly when bits are free and drops everything when they are dear', () => {
    const coef = block();
    const out = new Int16Array(64);
    trellis.prepare(coef, 0, invQ, u, 0);
    trellis.solve(0, cost, 8, out, 0);
    for (let k = 1; k < 64; k++) expect(out[k]).toBe(Math.round(coef[k] / 10) || 0);
    trellis.solve(1e30, cost, 8, out, 0);
    expect([...out.subarray(1)].every((v) => v === 0)).toBe(true);
    expect(trellis.result.bits).toBe(2);
    expect(trellis.result.floor).toBe(true);
  });

  it('spends fewer bits and accepts more distortion as lambda grows', () => {
    trellis.prepare(block(), 0, invQ, u, 0);
    let previous = { bits: Infinity, distortion: -1 };
    for (const lambda of [0, 0.1, 1, 10, 100, 1e4]) {
      trellis.solve(lambda, cost, 8);
      expect(trellis.result.bits).toBeLessThanOrEqual(previous.bits);
      expect(trellis.result.distortion).toBeGreaterThanOrEqual(previous.distortion);
      previous = { ...trellis.result };
    }
  });

  it('keeps protected coefficients at their rounded level whatever the lambda', () => {
    const coef = block();
    coef[1] = 37;
    coef[2] = -52;
    const out = new Int16Array(64);
    trellis.prepare(coef, 0, invQ, u, 2);
    trellis.solve(1e30, cost, 8, out, 0);
    expect(out[1]).toBe(Math.round(coef[1] / 10));
    expect(out[2]).toBe(Math.round(coef[2] / 10));
    expect([...out.subarray(3)].every((v) => v === 0)).toBe(true);
    expect(trellis.result.last).toBe(2);
    expect(trellis.result.floor).toBe(true);
  });
});
