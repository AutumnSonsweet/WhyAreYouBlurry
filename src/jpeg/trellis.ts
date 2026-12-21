// Rate-distortion optimised quantisation of the 63 AC coefficients of one block.
//
// JPEG has one quantisation table per component, so a block can only be made cheaper by choosing
// smaller levels than plain rounding would give: zeroing coefficients, or stepping a level down to
// a shorter size category. For a Lagrange multiplier lambda this picks the levels that minimise
//     D + lambda * R
// with D = sum u[k] * (a[k] - level[k])^2   (a = |coefficient| / q, u = distortion weight)
// and  R = Huffman bits of the (run, size) symbols + magnitude bits + end-of-block.
//
// The search is a dynamic programme over "which coefficient is the previous non-zero one" (the
// run-length coupling), as in mozjpeg's trellis quantiser, restricted to coefficients that pass a
// cheap necessary test.
//
// The lowest `protect` AC positions can be made exempt: when they round to non-zero they keep that
// level at every lambda. The codec's default protects none (JpegTuning.protect): keeping them cost
// the brushed areas more than it saved the rest.
//
// State lives at module level: one block at a time, prepare() then any number of solve() calls.

const MAX_CANDIDATES = 3; // size categories tried per coefficient
const LOOKBACK = 12; // previous non-zero positions considered per step
const MAX_LEVEL = 1023; // largest baseline AC magnitude

// Filled by prepare(): the coefficients that round to non-zero, in zigzag order.
const position = new Uint8Array(64);
const magnitude = new Float32Array(64);
const weight = new Float32Array(64);
const rounded = new Int32Array(64);
let count = 0;
let kept = 0; // leading entries that are protected
let zeroDistortion = 0;
let source: Float32Array = new Float32Array(0);
let sourceOffset = 0;

// Per-solve state.
const nodePosition = new Uint8Array(64);
const nodeCandidates = new Uint8Array(64);
const candidateLevel = new Int32Array(64 * MAX_CANDIDATES);
const candidateSize = new Uint8Array(64 * MAX_CANDIDATES);
const candidateGain = new Float64Array(64 * MAX_CANDIDATES);
const pathCost = new Float64Array(64);
const pathPrevious = new Int8Array(64);
const pathCandidate = new Uint8Array(64);

/** Outcome of the last solve(), AC coefficients only. */
export const result = {
  /** Entropy-coded bits under the cost table given to solve(). */
  bits: 0,
  /** Weighted squared error, in the units of `u`. */
  distortion: 0,
  /** Zigzag index of the last non-zero coefficient; 0 when all are zero. */
  last: 0,
  /** Nothing but protected coefficients is left: a larger lambda gives the same block. */
  floor: false,
};

/**
 * Load a block. `coef[offset + k]` are DCT coefficients in zigzag order.
 * @param invQ 1 / table entry
 * @param u distortion weight per coefficient, in level units
 * @param protect number of AC positions, from zigzag index 1, that are never thinned
 */
export function prepare(
  coef: Float32Array,
  offset: number,
  invQ: Float32Array,
  u: Float32Array,
  protect: number,
): void {
  let n = 0;
  let z = 0;
  kept = 0;
  for (let k = 1; k < 64; k++) {
    const c = coef[offset + k];
    const a = (c < 0 ? -c : c) * invQ[k];
    z += u[k] * a * a;
    if (a < 0.5) continue;
    if (k <= protect) kept = n + 1;
    position[n] = k;
    magnitude[n] = a;
    weight[n] = u[k];
    const level = (a + 0.5) | 0;
    rounded[n] = Math.min(level, MAX_LEVEL);
    n++;
  }
  count = n;
  zeroDistortion = z;
  source = coef;
  sourceOffset = offset;
}

/**
 * Optimise the loaded block for `lambda` and fill `result`. With `out`, also writes the signed
 * levels to out[outOffset + 1 .. outOffset + 63].
 * @param cost bits per AC symbol ((run << 4) | size)
 * @param minCost smallest entry of `cost` over symbols with size > 0
 */
export function solve(
  lambda: number,
  cost: Float32Array,
  minCost: number,
  out?: Int16Array,
  outOffset = 0,
): void {
  const eob = cost[0x00];
  const zrl = cost[0xf0];

  // Nodes: protected coefficients at their rounded level, and the others at every size category
  // whose distortion gain can pay for its cheapest possible coding.
  let m = 0;
  for (let i = 0; i < count; i++) {
    const a = magnitude[i];
    const u = weight[i];
    let level = rounded[i];
    let size = 32 - Math.clz32(level);
    let candidates = 0;
    const base = m * MAX_CANDIDATES;
    for (let t = 0; t < MAX_CANDIDATES; t++) {
      const gain = u * level * (level - 2 * a); // distortion change against zeroing; negative = better
      if (i < kept || -gain > lambda * (size + minCost)) {
        candidateLevel[base + candidates] = level;
        candidateSize[base + candidates] = size;
        candidateGain[base + candidates] = gain;
        candidates++;
      }
      if (i < kept || size === 1) break;
      size--;
      level = (1 << size) - 1;
    }
    if (candidates > 0) {
      nodePosition[m] = position[i];
      nodeCandidates[m] = candidates;
      m++;
    }
  }
  // Protected coefficients come first in zigzag order, so they are nodes 0 .. kept - 1.
  const mustPass = kept - 1; // every path runs through this node; -1 = none

  // pathCost[i]: cheapest way to code everything up to node i with node i non-zero.
  for (let i = 0; i < m; i++) {
    const pos = nodePosition[i];
    const base = i * MAX_CANDIDATES;
    const fromStart = i === 0 || mustPass < 0;
    let first = i > LOOKBACK ? i - LOOKBACK : 0;
    if (first < mustPass) first = mustPass;
    if (i <= mustPass) first = i - 1;
    let best = Infinity;
    let bestPrevious = -1;
    let bestCandidate = 0;
    for (let c = 0; c < nodeCandidates[i]; c++) {
      const size = candidateSize[base + c];
      const own = candidateGain[base + c] + lambda * size;
      if (fromStart) {
        const run = pos - 1;
        const total = own + lambda * (zrl * (run >> 4) + cost[((run & 15) << 4) | size]);
        if (total < best) {
          best = total;
          bestPrevious = -1;
          bestCandidate = c;
        }
      }
      for (let j = i - 1; j >= first && j >= 0; j--) {
        const run = pos - nodePosition[j] - 1;
        const total =
          pathCost[j] + own + lambda * (zrl * (run >> 4) + cost[((run & 15) << 4) | size]);
        if (total < best) {
          best = total;
          bestPrevious = j;
          bestCandidate = c;
        }
      }
    }
    pathCost[i] = best;
    pathPrevious[i] = bestPrevious;
    pathCandidate[i] = bestCandidate;
  }

  let end = -1;
  let bestTotal = mustPass < 0 ? lambda * eob : Infinity; // all AC coefficients zero
  for (let i = Math.max(mustPass, 0); i < m; i++) {
    const total = pathCost[i] + (nodePosition[i] < 63 ? lambda * eob : 0);
    if (total < bestTotal) {
      bestTotal = total;
      end = i;
    }
  }

  if (out) for (let k = 1; k < 64; k++) out[outOffset + k] = 0;
  let bits = end < 0 || nodePosition[end] < 63 ? eob : 0;
  let gain = 0;
  for (let i = end; i >= 0; i = pathPrevious[i]) {
    const c = i * MAX_CANDIDATES + pathCandidate[i];
    const previous = pathPrevious[i];
    const run = nodePosition[i] - (previous < 0 ? 0 : nodePosition[previous]) - 1;
    bits += zrl * (run >> 4) + cost[((run & 15) << 4) | candidateSize[c]] + candidateSize[c];
    gain += candidateGain[c];
    if (out) {
      const k = nodePosition[i];
      out[outOffset + k] = source[sourceOffset + k] < 0 ? -candidateLevel[c] : candidateLevel[c];
    }
  }
  result.bits = bits;
  result.distortion = zeroDistortion + gain;
  result.last = end < 0 ? 0 : nodePosition[end];
  result.floor = end <= mustPass;
}
