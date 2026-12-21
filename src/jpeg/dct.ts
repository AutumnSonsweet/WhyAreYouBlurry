// 8x8 forward / inverse DCT in floating point (AAN factorisation, as in libjpeg's jfdctflt.c /
// jidctflt.c). Coefficients follow the JPEG convention (orthonormal 2-D DCT-II of level-shifted
// samples) and are addressed in zigzag order everywhere outside this file.

import { ZIGZAG } from './tables.ts';

// AAN scale factors: aan[0] = 1, aan[k] = cos(k*pi/16) * sqrt(2).
const AAN = new Float64Array(8);
for (let k = 0; k < 8; k++) AAN[k] = k === 0 ? 1 : Math.cos((k * Math.PI) / 16) * Math.SQRT2;

// Per-coefficient factors, natural order.
const FDCT_DESCALE = new Float32Array(64);
const IDCT_PRESCALE = new Float32Array(64);
for (let v = 0; v < 8; v++) {
  for (let u = 0; u < 8; u++) {
    FDCT_DESCALE[v * 8 + u] = 1 / (AAN[u] * AAN[v] * 8);
    IDCT_PRESCALE[v * 8 + u] = (AAN[u] * AAN[v]) / 8;
  }
}

const work = new Float32Array(64);

/**
 * Forward DCT. `block` holds 64 level-shifted samples (row-major) and is used as scratch; the
 * coefficients are written to out[outOffset..+63] in zigzag order.
 */
export function fdct8x8(block: Float32Array, out: Float32Array, outOffset: number): void {
  const d = block;
  // Rows.
  for (let i = 0; i < 64; i += 8) {
    const t0 = d[i] + d[i + 7],
      t7 = d[i] - d[i + 7];
    const t1 = d[i + 1] + d[i + 6],
      t6 = d[i + 1] - d[i + 6];
    const t2 = d[i + 2] + d[i + 5],
      t5 = d[i + 2] - d[i + 5];
    const t3 = d[i + 3] + d[i + 4],
      t4 = d[i + 3] - d[i + 4];
    let t10 = t0 + t3,
      t13 = t0 - t3,
      t11 = t1 + t2,
      t12 = t1 - t2;
    d[i] = t10 + t11;
    d[i + 4] = t10 - t11;
    const z1 = (t12 + t13) * Math.SQRT1_2;
    d[i + 2] = t13 + z1;
    d[i + 6] = t13 - z1;
    t10 = t4 + t5;
    t11 = t5 + t6;
    t12 = t6 + t7;
    const z5 = (t10 - t12) * 0.382683433;
    const z2 = 0.5411961 * t10 + z5;
    const z4 = 1.306562965 * t12 + z5;
    const z3 = t11 * Math.SQRT1_2;
    const z11 = t7 + z3,
      z13 = t7 - z3;
    d[i + 5] = z13 + z2;
    d[i + 3] = z13 - z2;
    d[i + 1] = z11 + z4;
    d[i + 7] = z11 - z4;
  }
  // Columns.
  for (let i = 0; i < 8; i++) {
    const t0 = d[i] + d[i + 56],
      t7 = d[i] - d[i + 56];
    const t1 = d[i + 8] + d[i + 48],
      t6 = d[i + 8] - d[i + 48];
    const t2 = d[i + 16] + d[i + 40],
      t5 = d[i + 16] - d[i + 40];
    const t3 = d[i + 24] + d[i + 32],
      t4 = d[i + 24] - d[i + 32];
    let t10 = t0 + t3,
      t13 = t0 - t3,
      t11 = t1 + t2,
      t12 = t1 - t2;
    d[i] = t10 + t11;
    d[i + 32] = t10 - t11;
    const z1 = (t12 + t13) * Math.SQRT1_2;
    d[i + 16] = t13 + z1;
    d[i + 48] = t13 - z1;
    t10 = t4 + t5;
    t11 = t5 + t6;
    t12 = t6 + t7;
    const z5 = (t10 - t12) * 0.382683433;
    const z2 = 0.5411961 * t10 + z5;
    const z4 = 1.306562965 * t12 + z5;
    const z3 = t11 * Math.SQRT1_2;
    const z11 = t7 + z3,
      z13 = t7 - z3;
    d[i + 40] = z13 + z2;
    d[i + 24] = z13 - z2;
    d[i + 8] = z11 + z4;
    d[i + 56] = z11 - z4;
  }
  for (let k = 0; k < 64; k++) {
    const n = ZIGZAG[k];
    out[outOffset + k] = d[n] * FDCT_DESCALE[n];
  }
}

/**
 * Inverse DCT. Reads dequantised coefficients coef[offset..+63] (zigzag order) and writes 64
 * samples (row-major, still level-shifted, not clamped) to `out`.
 */
export function idct8x8(coef: Float32Array, offset: number, out: Float32Array): void {
  const w = work;
  for (let k = 0; k < 64; k++) {
    const n = ZIGZAG[k];
    w[n] = coef[offset + k] * IDCT_PRESCALE[n];
  }
  // Columns.
  for (let i = 0; i < 8; i++) {
    let t0 = w[i],
      t1 = w[i + 16],
      t2 = w[i + 32],
      t3 = w[i + 48];
    let t10 = t0 + t2,
      t11 = t0 - t2;
    const t13 = t1 + t3;
    let t12 = (t1 - t3) * Math.SQRT2 - t13;
    t0 = t10 + t13;
    t3 = t10 - t13;
    t1 = t11 + t12;
    t2 = t11 - t12;
    let t4 = w[i + 8],
      t5 = w[i + 24],
      t6 = w[i + 40],
      t7 = w[i + 56];
    const z13 = t6 + t5,
      z10 = t6 - t5,
      z11 = t4 + t7,
      z12 = t4 - t7;
    t7 = z11 + z13;
    t11 = (z11 - z13) * Math.SQRT2;
    const z5 = (z10 + z12) * 1.847759065;
    t10 = 1.0823922 * z12 - z5;
    t12 = -2.61312593 * z10 + z5;
    t6 = t12 - t7;
    t5 = t11 - t6;
    t4 = t10 + t5;
    w[i] = t0 + t7;
    w[i + 56] = t0 - t7;
    w[i + 8] = t1 + t6;
    w[i + 48] = t1 - t6;
    w[i + 16] = t2 + t5;
    w[i + 40] = t2 - t5;
    w[i + 32] = t3 + t4;
    w[i + 24] = t3 - t4;
  }
  // Rows.
  for (let i = 0; i < 64; i += 8) {
    let t0 = w[i],
      t1 = w[i + 2],
      t2 = w[i + 4],
      t3 = w[i + 6];
    let t10 = t0 + t2,
      t11 = t0 - t2;
    const t13 = t1 + t3;
    let t12 = (t1 - t3) * Math.SQRT2 - t13;
    t0 = t10 + t13;
    t3 = t10 - t13;
    t1 = t11 + t12;
    t2 = t11 - t12;
    let t4 = w[i + 1],
      t5 = w[i + 3],
      t6 = w[i + 5],
      t7 = w[i + 7];
    const z13 = t6 + t5,
      z10 = t6 - t5,
      z11 = t4 + t7,
      z12 = t4 - t7;
    t7 = z11 + z13;
    t11 = (z11 - z13) * Math.SQRT2;
    const z5 = (z10 + z12) * 1.847759065;
    t10 = 1.0823922 * z12 - z5;
    t12 = -2.61312593 * z10 + z5;
    t6 = t12 - t7;
    t5 = t11 - t6;
    t4 = t10 + t5;
    out[i] = t0 + t7;
    out[i + 7] = t0 - t7;
    out[i + 1] = t1 + t6;
    out[i + 6] = t1 - t6;
    out[i + 2] = t2 + t5;
    out[i + 5] = t2 - t5;
    out[i + 4] = t3 + t4;
    out[i + 3] = t3 - t4;
  }
}
