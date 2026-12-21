// Baseline JPEG with a quality allocation per 8x8 block, as a BudgetCodec.
//
//   const codec = new JpegCodec(image);              // colour transform + DCT, once
//   codec.setWeights(weights);                       // one weight per 8x8 cell of the image
//   fitToBudget(codec, 100_000, newFitState());      // see budget/fit.ts
//
// How it works
//   * DCT coefficients are cached. Changing weights never repeats the transform; changing pixels
//     repeats it for the MCUs touched (refresh()).
//   * A "setting" is a quantisation table: the reference shape times one of SCALES. For a table,
//     every block gets a few precomputed encodings ("tiers"), each the rate-distortion optimum for
//     one Lagrange multiplier on a geometric ladder (trellis.ts). Stored per tier: AC bits R and
//     distortion D, and the multiplier range in which the tier is the block's best choice (lower
//     convex hull).
//   * A plan gives every block the tier minimising weight * D + lambda * R. One lambda serves the
//     whole image: every block's tier thresholds are binned once on a fixed grid of multipliers,
//     which gives the AC size at every grid point, and a few exact evaluations settle the DC part.
//     DC levels are chosen along the scan with the same criterion (a DC is coded as the difference
//     to the previous block, so it cannot be tabulated per block). The plan depends on the pixels,
//     the weights, the rate model and the target only, never on earlier plans.
//   * Tiers are filled lazily: refresh() marks the MCUs it touched, and a table's tiers are brought
//     up to date when a plan next needs that table.
//   * Comparing tables needs no exact plan: sketch() estimates one from the tiers of one MCU in
//     four, and the rest of a table's tiers are filled only when it is planned for real.
//   * Floors, so that starving a region never turns it into flat tiles or shifts its colour: a
//     block is thinned at most floorThinning times as hard as its table's natural multiplier, a DC
//     level stays within one step of its rounded value, the DC step itself is capped, and the table
//     never gets coarser than scales[0].
//   * encode() quantises each block at its tier, builds Huffman tables for the actual symbol
//     statistics and writes the file.

import type { BudgetCodec, Encoded, Plan } from '../budget/codec.ts';
import { checksum, type Rect, type RgbaImage } from '../image.ts';
import { fdct8x8 } from './dct.ts';
import { buildOptimalSpec, costTable } from './huffman.ts';
import { type BlockGrid, decodePlane, reconstruct } from './reconstruct.ts';
import { type HuffmanSpec, referenceShape, STD_HUFFMAN, scaledTable } from './tables.ts';
import * as trellis from './trellis.ts';
import { extraLength, overheadBytes, token, writeJpeg } from './writer.ts';

export type Subsampling = '420' | '444';

/** Knobs of the encoder. The defaults are the product's behaviour; scripts vary them to measure. */
export interface JpegTuning {
  /** How far the reference tables are flattened from Annex K; see referenceShape(). */
  flatten: number;
  /** Table scales to choose from, coarse to fine. The first is the quality floor. */
  scales: readonly number[];
  /** Largest DC entry of the [luma, chroma] table. */
  dcCap: readonly [number, number];
  /** Weight of a DC error relative to an AC error of the same component, [luma, chroma]. */
  dcWeight: readonly [number, number];
  /** Steps a DC level may move from its rounded value to code cheaper. */
  dcSlack: number;
  /** Weight of chroma errors relative to luma; null = luma samples per chroma sample. */
  chromaWeight: number | null;
  /** Lowest AC positions that are never thinned, [luma, chroma]. */
  protect: readonly [number, number];
  /** Encodings prepared per block and table. */
  tierCount: number;
  /**
   * How hard a block may be thinned at most: the multiplier of its last tier relative to the
   * table's natural one. Infinity lets a block lose every unprotected AC coefficient.
   */
  floorThinning: number;
  /** Tables whose tiers are kept in memory. */
  maxTierSets: number;
}

/**
 * Longest side of a file this codec writes. The format allows 65535, but libjpeg and
 * libjpeg-turbo (JPEG_MAX_DIMENSION), and with them Chrome, Firefox and Pillow, refuse more.
 */
export const MAX_SIDE = 65500;

/** Ratio between neighbouring table scales. */
export const SCALE_STEP = 1.3;
const FINEST_SCALE = 12 / SCALE_STEP ** 23; // every table entry rounds to 1 or 2

/** `count` scales ending at the finest, the first being about `coarsest`. */
export function scaleLadder(coarsest: number): number[] {
  const count = Math.round(Math.log(coarsest / FINEST_SCALE) / Math.log(SCALE_STEP)) + 1;
  return Array.from({ length: count }, (_, i) => FINEST_SCALE * SCALE_STEP ** (count - 1 - i));
}

// Measured choices, each on a set of test pictures.
export const DEFAULT_TUNING: JpegTuning = {
  flatten: 0.5,
  // Coarser tables than this look no better than the same bytes on fewer pixels, and leave the
  // unbrushed part too close to the blockiness limit for a brush to take anything from it.
  scales: scaleLadder(2.5),
  // Coarse chroma DC steps and DC values pulled towards the previous block's are what tints
  // faces at low rates.
  dcCap: [255, 24],
  dcWeight: [1, 4],
  dcSlack: 1,
  chromaWeight: null,
  protect: [0, 0],
  tierCount: 8,
  // Up to here, unbrushed areas stay under a blockiness ratio of 3 whatever the brush weight.
  floorThinning: 16,
  maxTierSets: 4,
};

/** The knobs that would otherwise hang or crash the codec; returns `tuning`. */
function checkTuning(tuning: JpegTuning): JpegTuning {
  const { scales, tierCount, maxTierSets, floorThinning } = tuning;
  if (!(scales.length > 0 && scales.every((s) => Number.isFinite(s) && s > 0)))
    throw new RangeError('tuning.scales: at least one positive scale');
  if (!(Number.isInteger(tierCount) && tierCount >= 2 && tierCount < 255))
    throw new RangeError('tuning.tierCount: an integer from 2 to 254');
  if (!(Number.isInteger(maxTierSets) && maxTierSets >= 1))
    throw new RangeError('tuning.maxTierSets: an integer from 1 up');
  if (!(floorThinning > 0)) throw new RangeError('tuning.floorThinning: more than 0');
  return tuning;
}

const LAMBDA_MIN = 1e-9;
const LAMBDA_MAX = 1e15;
const UNSET_TIER = 255;
/** The grid the multiplier is chosen on: steps of 2^(1/32), about 2%, from LAMBDA_MIN. */
const STEPS_PER_OCTAVE = 32;
const LOG_LAMBDA_MIN = Math.log2(LAMBDA_MIN);
const GRID_SIZE = Math.ceil((Math.log2(LAMBDA_MAX) - LOG_LAMBDA_MIN) * STEPS_PER_OCTAVE) + 1;
const gridLambda = (j: number): number => 2 ** (LOG_LAMBDA_MIN + j / STEPS_PER_OCTAVE);
/** Index of the first grid point above `lambda` (log2 given); GRID_SIZE if there is none. */
const gridAbove = (logLambda: number): number =>
  Math.max(0, Math.min(GRID_SIZE, Math.floor((logLambda - LOG_LAMBDA_MIN) * STEPS_PER_OCTAVE) + 1));
/** The finest grid point at which `acBits` is at most `room`; GRID_SIZE if there is none. */
function finestFitting(acBits: Float64Array, room: number): number {
  let lo = 0;
  let hi = GRID_SIZE;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (acBits[mid] <= room) hi = mid;
    else lo = mid + 1;
  }
  return hi;
}
/** Rounds of exact evaluation that settle the DC part of the size; see settle(). */
const DC_ROUNDS = 4;
/** A sketch looks at one MCU in SAMPLE_EVERY, on a lattice that spreads them over the image... */
const SAMPLE_EVERY = 4;
const inSample = (mx: number, my: number): boolean => (mx + 2 * my) % SAMPLE_EVERY === 0;
/** ...in images of at least this many MCUs; smaller ones are sketched from all their tiers. */
const SAMPLE_FROM = 1024;

const bitLength = (v: number): number => 32 - Math.clz32(v);

/**
 * The multiplier at which plain rounding with a table of this scale is about optimal (uniform
 * quantiser: dD/dR = -2 ln2 * step^2 / 12). The tier ladder of a table is centred on it.
 */
const naturalLambda = (scale: number): number => 0.1155 * scale * scale;

/**
 * The multipliers a block's tiers are solved at: evenly spaced in the logarithm from a quarter of
 * the natural one (close to plain rounding) up to the floor. Without a floor the steps are
 * doublings and the last tier drops everything that may be dropped.
 */
function tierLadder(natural: number, floorThinning: number, count: number): Float64Array {
  const lambdas = new Float64Array(count);
  const first = natural / 4;
  const step = Number.isFinite(floorThinning) ? (floorThinning * 4) ** (1 / (count - 1)) : 2;
  for (let k = 0; k < count; k++) lambdas[k] = first * step ** k;
  lambdas[count - 1] = Number.isFinite(floorThinning) ? natural * floorThinning : 1e30;
  return lambdas;
}

interface Component extends BlockGrid {
  readonly count: number;
  /** 0 = luma tables, 1 = chroma tables. */
  readonly table: 0 | 1;
  /** Block indices in coding order. */
  readonly order: Uint32Array;
  /** 64 DCT coefficients per block, zigzag order. */
  readonly coef: Float32Array;
  /** 1 / weight per block. */
  readonly invWeight: Float32Array;
  /** log2 of invWeight. */
  readonly logInvWeight: Float32Array;
}

/** The tiers of every block under one quantisation table and one rate model. */
interface TierSet {
  readonly scaleIndex: number;
  readonly tables: Uint8Array[];
  readonly invQ: Float32Array[];
  /** Distortion weight per coefficient in level units, [luma, chroma]. */
  readonly u: Float32Array[];
  readonly lambdas: Float64Array;
  readonly costs: readonly Float32Array[];
  readonly minAcCost: number[];
  /** Per component, per block and tier: AC bits, distortion, and the largest lambda / weight for
   *  which the tier is the block's choice (-1 if it never is). */
  readonly tiers: { bits: Uint16Array; dist: Float32Array; upTo: Float32Array }[];
  /** Whether the tiers of every MCU are kept, or only of those a sketch looks at. */
  whole: boolean;
  /** Per MCU: 1 when its tiers are wanted and its pixels changed since they were filled. */
  readonly stale: Uint8Array;
  staleCount: number;
  /** The MCU row where a fill of some of the stale MCUs (prefill()) goes on from. */
  cursor: number;
  /** Counts fills, so that what was derived from the tiers knows when it is out of date. */
  version: number;
  /** acCurve() of all blocks and of the sampled ones, while up to date. */
  readonly curves: [Curve | null, Curve | null];
}

/** The AC part of a plan at each grid multiplier. */
interface Curve {
  /** TierSet.version and the codec's weights version it was made from. */
  readonly version: number;
  readonly weights: number;
  readonly bits: Float64Array;
  /** Weighted distortion. */
  readonly dist: Float64Array;
}

export interface JpegPlan extends Plan {
  /** The multiplier the AC tiers were chosen at; between two grid points when some of the blocks
   *  took the finer one's tier. */
  readonly lambda: number;
  /** Per component: tier of each block. */
  readonly tier: Uint8Array[];
  /** Per component: quantised DC of each block. */
  readonly dc: Int16Array[];
  /** @internal */
  readonly tierSet: TierSet;
}

export interface JpegEncoded extends Encoded {
  /** @internal Bits per symbol of this file's Huffman tables, for adopt(). */
  readonly costs: Float32Array[];
}

/** A rate model: bits per symbol for [DC luma, DC chroma, AC luma, AC chroma]. Not changed in
 *  place: adopt() replaces it. */
export type RateModel = readonly Float32Array[];

export class JpegCodec implements BudgetCodec<JpegPlan, JpegEncoded> {
  readonly width: number;
  readonly height: number;
  readonly lumaSampling: 1 | 2;
  /** The 8x8 cells of the image: what weights and per-cell statistics are indexed by. */
  readonly cellsX: number;
  readonly cellsY: number;
  readonly settingCount: number;
  calibrated = false;

  private image: RgbaImage;
  private readonly tuning: JpegTuning;
  private readonly shape: [Float32Array, Float32Array];
  private readonly chromaWeight: number;
  /** Side of an MCU, the square of pixels the encoder reads and writes as one. */
  readonly mcuSize: number;
  private readonly mcusX: number;
  private readonly mcusY: number;
  /** See readChecksums(). */
  private readonly read: Int32Array;
  private readonly components: readonly [Component, Component, Component];
  private costs: RateModel;
  private readonly genericCosts: RateModel;
  /** Scale index -> tiers, most recently used last. */
  private readonly tierSets = new Map<number, TierSet>();
  /** Counts setWeights() calls. */
  private weightsVersion = 0;
  /** What sketch() looks at; null in small images, where it looks at everything. */
  private readonly sample: {
    /** Per MCU: 1 if sampled. */
    readonly mcus: Uint8Array;
    /** Per component: the sampled blocks. */
    readonly blocks: Uint32Array[];
    /** Sampled MCUs / all MCUs. */
    readonly share: number;
  } | null;
  private levelCache: {
    tierSet: TierSet;
    levels: Int16Array[];
    tier: Uint8Array[];
    /** Zigzag index of each block's last non-zero coefficient. */
    last: Uint8Array[];
  } | null = null;

  /**
   * @param image pixels, kept by reference: change them (or setImage()), then call refresh().
   *   Alpha is ignored.
   */
  constructor(
    image: RgbaImage,
    options: { subsampling?: Subsampling; tuning?: Partial<JpegTuning> } = {},
  ) {
    const { width, height } = image;
    if (!(width >= 1 && height >= 1 && width <= MAX_SIDE && height <= MAX_SIDE)) {
      throw new RangeError(`unsupported image size ${width}x${height}`);
    }
    if (image.data.length < width * height * 4) throw new RangeError('pixel buffer too small');
    this.image = image;
    this.width = width;
    this.height = height;
    this.tuning = checkTuning({ ...DEFAULT_TUNING, ...options.tuning });
    this.lumaSampling = options.subsampling === '444' ? 1 : 2;
    this.chromaWeight = this.tuning.chromaWeight ?? this.lumaSampling ** 2;
    this.shape = referenceShape(this.tuning.flatten);
    this.settingCount = this.tuning.scales.length;
    this.cellsX = Math.ceil(width / 8);
    this.cellsY = Math.ceil(height / 8);

    const hs = this.lumaSampling;
    this.mcuSize = 8 * hs;
    this.mcusX = Math.ceil(width / this.mcuSize);
    this.mcusY = Math.ceil(height / this.mcuSize);
    this.read = new Int32Array(this.mcusX * this.mcusY);
    const lumaW = this.mcusX * hs;
    const lumaH = this.mcusY * hs;
    const lumaOrder = new Uint32Array(lumaW * lumaH);
    let n = 0;
    for (let my = 0; my < this.mcusY; my++) {
      for (let mx = 0; mx < this.mcusX; mx++) {
        for (let v = 0; v < hs; v++) {
          for (let h = 0; h < hs; h++) lumaOrder[n++] = (my * hs + v) * lumaW + mx * hs + h;
        }
      }
    }
    const chromaOrder = Uint32Array.from({ length: this.mcusX * this.mcusY }, (_, i) => i);
    const component = (bw: number, bh: number, table: 0 | 1, order: Uint32Array): Component => ({
      bw,
      bh,
      count: bw * bh,
      table,
      order,
      coef: new Float32Array(bw * bh * 64),
      invWeight: new Float32Array(bw * bh).fill(1),
      logInvWeight: new Float32Array(bw * bh),
    });
    this.components = [
      component(lumaW, lumaH, 0, lumaOrder),
      component(this.mcusX, this.mcusY, 1, chromaOrder),
      component(this.mcusX, this.mcusY, 1, chromaOrder),
    ];
    this.genericCosts = STD_HUFFMAN.map((spec) => costTable(spec, 16));
    this.costs = this.genericCosts;
    this.sample = this.mcusX * this.mcusY >= SAMPLE_FROM ? this.makeSample() : null;
    this.transform(0, 0, this.mcusX, this.mcusY);
  }

  private makeSample(): NonNullable<JpegCodec['sample']> {
    const mcus = new Uint8Array(this.mcusX * this.mcusY);
    let sampled = 0;
    for (let my = 0; my < this.mcusY; my++) {
      for (let mx = 0; mx < this.mcusX; mx++) {
        if (inSample(mx, my)) {
          mcus[my * this.mcusX + mx] = 1;
          sampled++;
        }
      }
    }
    const blocks = this.components.map(() => [] as number[]);
    for (let my = 0; my < this.mcusY; my++) {
      for (let mx = 0; mx < this.mcusX; mx++) {
        if (mcus[my * this.mcusX + mx]) {
          this.forEachBlock(mx, my, mx + 1, my + 1, (c, b) => blocks[c].push(b));
        }
      }
    }
    return {
      mcus,
      blocks: blocks.map((list) => Uint32Array.from(list)),
      share: sampled / mcus.length,
    };
  }

  /**
   * One positive weight per cell, row-major, cellsX * cellsY of them; 1 is neutral. A block's
   * distortion counts `weight` times. A chroma block takes the mean of the cells it covers.
   */
  setWeights(cellWeights: Float32Array): void {
    const { cellsX, cellsY } = this;
    if (cellWeights.length !== cellsX * cellsY) throw new RangeError('weight grid size mismatch');
    const [luma, cb, cr] = this.components;
    const clean = (w: number) => Math.max(w, 1e-6); // also maps NaN to the floor
    // Luma blocks beyond the image edge (MCU padding) take the weight of the nearest cell.
    const at = (bx: number, by: number) =>
      clean(cellWeights[Math.min(by, cellsY - 1) * cellsX + Math.min(bx, cellsX - 1)]);
    for (let by = 0; by < luma.bh; by++) {
      for (let bx = 0; bx < luma.bw; bx++) luma.invWeight[by * luma.bw + bx] = 1 / at(bx, by);
    }
    const hs = this.lumaSampling;
    for (let by = 0; by < cb.bh; by++) {
      for (let bx = 0; bx < cb.bw; bx++) {
        let sum = 0;
        for (let v = 0; v < hs; v++) {
          for (let h = 0; h < hs; h++) sum += at(bx * hs + h, by * hs + v);
        }
        cb.invWeight[by * cb.bw + bx] = cr.invWeight[by * cb.bw + bx] = (hs * hs) / sum;
      }
    }
    for (const comp of this.components) {
      for (let b = 0; b < comp.count; b++) comp.logInvWeight[b] = Math.log2(comp.invWeight[b]);
    }
    this.weightsVersion++;
  }

  /** Call after the pixels in `rect` changed: repeats the transform there and updates the tiers. */
  refresh(rect: Rect): void {
    const s = this.mcuSize;
    const mx0 = Math.max(0, Math.floor(rect.x0 / s));
    const my0 = Math.max(0, Math.floor(rect.y0 / s));
    // Edge MCUs repeat the last pixel row and column, so they depend on them.
    const mx1 = rect.x1 >= this.width ? this.mcusX : Math.ceil(rect.x1 / s);
    const my1 = rect.y1 >= this.height ? this.mcusY : Math.ceil(rect.y1 / s);
    if (mx0 >= mx1 || my0 >= my1) return;
    this.transform(mx0, my0, mx1, my1);
    for (const tierSet of this.tierSets.values()) {
      for (let my = my0; my < my1; my++) {
        for (let m = my * this.mcusX + mx0; m < my * this.mcusX + mx1; m++) {
          if (tierSet.stale[m] || !this.wanted(tierSet, m)) continue;
          tierSet.stale[m] = 1;
          tierSet.staleCount++;
        }
      }
    }
    const cache = this.levelCache;
    if (cache) {
      this.forEachBlock(mx0, my0, mx1, my1, (c, b) => {
        cache.tier[c][b] = UNSET_TIER;
      });
    }
  }

  /** Per MCU, row-major: the checksum() of the pixels it was made from, when they were read. */
  readChecksums(): Int32Array {
    return this.read.slice();
  }

  guessSetting(budgetBytes: number): number {
    // Rule of thumb from the test images: a table scale of 0.6 / (bits per pixel).
    const wanted = 0.6 / Math.max((budgetBytes * 8) / (this.width * this.height), 1e-3);
    const { scales } = this.tuning;
    let best = 0;
    for (let i = 1; i < scales.length; i++) {
      if (Math.abs(Math.log(scales[i] / wanted)) < Math.abs(Math.log(scales[best] / wanted))) {
        best = i;
      }
    }
    return best;
  }

  plan(setting: number, targetBits: number): JpegPlan {
    return this.allocate(this.tierSetAt(setting, true), targetBits);
  }

  /**
   * What plan() would give, estimated from the tiers of the sampled MCUs (the DC part is exact).
   * Settles on the same grid multiplier as plan() would if the sample were the image.
   */
  sketch(setting: number, targetBits: number): Plan {
    const { sample } = this;
    if (!sample) return this.plan(setting, targetBits);
    const tierSet = this.tierSetAt(setting, false);
    const curve = this.acCurve(tierSet, true);
    const dc = this.components.map((c) => new Int16Array(c.count));
    let dcDistortion = 0;
    const { j, bits } = this.settle(tierSet, curve.bits, targetBits, (at) => {
      const chosen = this.chooseDcs(tierSet, gridLambda(at), dc);
      dcDistortion = chosen.distortion;
      return curve.bits[at] + chosen.bits;
    });
    const saturated = j === 0 && bits <= targetBits;
    const starved = bits > targetBits;
    let distortion = curve.dist[j] + dcDistortion;
    let used = bits;
    if (!saturated && !starved) {
      // As plan() does: the AC of the finest grid point that fits with these DC levels, then
      // part of the way to the next finer one.
      const dcBits = bits - curve.bits[j];
      const at = finestFitting(curve.bits, targetBits - dcBits);
      used = curve.bits[at] + dcBits;
      distortion = curve.dist[at] + dcDistortion;
      if (at > 0) {
        const step = curve.bits[at - 1] - curve.bits[at];
        const share = step > 0 ? Math.min(1, (targetBits - used) / step) : 0;
        distortion -= share * (curve.dist[at] - curve.dist[at - 1]);
        used += share * step;
      }
    }
    return { setting, bits: used, distortion, saturated, starved };
  }

  encode(plan: JpegPlan): JpegEncoded {
    const { levels, last: lasts } = this.quantise(plan);
    const [luma, chroma] = this.components;
    const perMcu = this.lumaSampling * this.lumaSampling;
    const mostPerMcu = (perMcu + 2) * 80; // more tokens than an MCU can produce
    let tokens = new Uint32Array(Math.max(1024, luma.count * 6));
    let n = 0;
    const previousDc = [0, 0, 0];
    const put = (c: number, b: number) => {
      const blockLevels = levels[c];
      const o = b * 64;
      const dcTable = c === 0 ? 0 : 1;
      const acTable = dcTable + 2;
      const diff = blockLevels[o] - previousDc[c];
      previousDc[c] = blockLevels[o];
      let size = bitLength(diff < 0 ? -diff : diff);
      tokens[n++] = token(dcTable, size, diff < 0 ? diff + (1 << size) - 1 : diff);
      const last = lasts[c][b];
      let run = 0;
      for (let k = 1; k <= last; k++) {
        const v = blockLevels[o + k];
        if (v === 0) {
          run++;
          continue;
        }
        for (; run > 15; run -= 16) tokens[n++] = token(acTable, 0xf0, 0);
        size = bitLength(v < 0 ? -v : v);
        tokens[n++] = token(acTable, (run << 4) | size, v < 0 ? v + (1 << size) - 1 : v);
        run = 0;
      }
      if (last < 63) tokens[n++] = token(acTable, 0x00, 0); // end of block
    };
    let lumaIndex = 0;
    for (let m = 0; m < chroma.count; m++) {
      if (n + mostPerMcu > tokens.length) {
        const bigger = new Uint32Array(tokens.length * 2 + mostPerMcu);
        bigger.set(tokens.subarray(0, n));
        tokens = bigger;
      }
      for (let i = 0; i < perMcu; i++) put(0, luma.order[lumaIndex++]);
      put(1, m);
      put(2, m);
    }

    const counts = [0, 1, 2, 3].map(() => new Uint32Array(256));
    let payloadBits = 0;
    for (let i = 0; i < n; i++) {
      const table = tokens[i] >>> 28;
      const symbol = (tokens[i] >>> 16) & 255;
      counts[table][symbol]++;
      payloadBits += extraLength(table, symbol);
    }
    const specs: HuffmanSpec[] = counts.map(buildOptimalSpec);
    // The rate model this file suggests: its real code lengths, and for symbols it did not use,
    // the Annex K length plus a penalty.
    const costs = specs.map((spec, t) => {
      const cost = costTable(spec, 0);
      for (let s = 0; s < 256; s++) {
        if (cost[s]) payloadBits += counts[t][s] * cost[s];
        else cost[s] = Math.min(16, this.genericCosts[t][s] + 2);
      }
      return cost;
    });
    const bytes = writeJpeg({
      width: this.width,
      height: this.height,
      lumaSampling: this.lumaSampling,
      tables: plan.tierSet.tables,
      specs,
      tokens,
      tokenCount: n,
      payloadBits,
    });
    return { bytes, overheadBytes: overheadBytes(specs), costs };
  }

  adopt(encoded: JpegEncoded): void {
    this.useRateModel(encoded.costs);
  }

  /** The rate model in use: the generic one, or the last one adopt() fitted. */
  rateModel(): RateModel {
    return this.costs;
  }

  /**
   * Go back to a rate model rateModel() gave, or with null to the generic one of a codec that has
   * not adopted any (calibrated is false again). Earlier plans become stale.
   */
  useRateModel(model: RateModel | null): void {
    this.costs = model ?? this.genericCosts;
    this.calibrated = model !== null;
    this.tierSets.clear();
    this.levelCache = null;
  }

  /**
   * Read the pixels from `image`, of the same size, from now on; then call refresh() where they
   * differ from the ones read before.
   */
  setImage(image: RgbaImage): void {
    if (image.width !== this.width || image.height !== this.height)
      throw new RangeError('setImage: another size');
    this.image = image;
  }

  /**
   * The luma a decoder computes for `plan`, before colour conversion: `stride` samples per row,
   * the image's in the top-left `width` x `height`.
   */
  lumaPlane(plan: JpegPlan): { plane: Uint8Array; stride: number } {
    return decodePlane(this.components[0], this.quantise(plan).levels[0], plan.tierSet.tables[0]);
  }

  /** The pixels a decoder shows for `plan`. */
  reconstruct(plan: JpegPlan): RgbaImage {
    return reconstruct({
      width: this.width,
      height: this.height,
      lumaSampling: this.lumaSampling,
      grids: this.components,
      levels: this.quantise(plan).levels,
      tables: plan.tierSet.tables,
    });
  }

  /** The quantisation table scale behind a setting. */
  scaleOf(setting: number): number {
    return this.tuning.scales[setting];
  }

  /**
   * How hard `plan` thins coefficients: its multiplier relative to the one at which plain rounding
   * with its table is about optimal. Around 1 the table suits the byte limit; well above, the
   * limit is tight even for the table in use.
   */
  thinningOf(plan: JpegPlan): number {
    return plan.saturated ? 0 : plan.lambda / naturalLambda(this.scaleOf(plan.setting));
  }

  /**
   * Estimated bits `plan` spends on each cell: its luma block plus its share of the chroma blocks
   * over it. The data behind a "where did the bytes go" map.
   */
  bitsPerCell(plan: JpegPlan): Float32Array {
    const { cellsX, cellsY } = this;
    const out = new Float32Array(cellsX * cellsY);
    const hs = this.lumaSampling;
    this.components.forEach((comp, c) => {
      const acBits = plan.tierSet.tiers[c].bits;
      const cost = plan.tierSet.costs[comp.table];
      const tierCount = this.tuning.tierCount;
      const blockBits = new Float32Array(comp.count);
      let previous = 0;
      for (let i = 0; i < comp.order.length; i++) {
        const b = comp.order[i];
        const diff = plan.dc[c][b] - previous;
        previous = plan.dc[c][b];
        const size = bitLength(diff < 0 ? -diff : diff);
        blockBits[b] = acBits[b * tierCount + plan.tier[c][b]] + cost[size] + size;
      }
      const span = c === 0 ? 1 : hs; // cells per block in each direction
      const share = 1 / (span * span);
      for (let cy = 0; cy < cellsY; cy++) {
        for (let cx = 0; cx < cellsX; cx++) {
          const b = Math.floor(cy / span) * comp.bw + Math.floor(cx / span);
          out[cy * cellsX + cx] += blockBits[b] * share;
        }
      }
    });
    return out;
  }

  /** Mean squared luma error per cell under `plan`, in squared grey levels. */
  lumaErrorPerCell(plan: JpegPlan): Float32Array {
    const { cellsX, cellsY } = this;
    const luma = this.components[0];
    const levels = this.quantise(plan).levels[0];
    const table = plan.tierSet.tables[0];
    const out = new Float32Array(cellsX * cellsY);
    for (let cy = 0; cy < cellsY; cy++) {
      for (let cx = 0; cx < cellsX; cx++) {
        const o = (cy * luma.bw + cx) * 64;
        let sum = 0;
        for (let k = 0; k < 64; k++) {
          const d = luma.coef[o + k] - levels[o + k] * table[k];
          sum += d * d;
        }
        out[cy * cellsX + cx] = sum / 64;
      }
    }
    return out;
  }

  /** Variance of the luma inside each cell of the current pixels: how much detail there is to keep. */
  lumaDetailPerCell(): Float32Array {
    const { cellsX, cellsY } = this;
    const luma = this.components[0];
    const out = new Float32Array(cellsX * cellsY);
    for (let cy = 0; cy < cellsY; cy++) {
      for (let cx = 0; cx < cellsX; cx++) {
        const o = (cy * luma.bw + cx) * 64;
        let sum = 0;
        for (let k = 1; k < 64; k++) sum += luma.coef[o + k] * luma.coef[o + k];
        out[cy * cellsX + cx] = sum / 64;
      }
    }
    return out;
  }

  /** Per cell: 1 when `plan` has the cell's luma block at its floor, where it cannot give more. */
  floorCells(plan: JpegPlan): Uint8Array {
    const { cellsX, cellsY } = this;
    const { tierCount } = this.tuning;
    const luma = this.components[0];
    const bits = plan.tierSet.tiers[0].bits;
    const out = new Uint8Array(cellsX * cellsY);
    for (let cy = 0; cy < cellsY; cy++) {
      for (let cx = 0; cx < cellsX; cx++) {
        const o = (cy * luma.bw + cx) * tierCount;
        const tier = plan.tier[0][cy * luma.bw + cx];
        out[cy * cellsX + cx] = bits[o + tier] <= bits[o + tierCount - 1] ? 1 : 0;
      }
    }
    return out;
  }

  /**
   * Per cell: 1 when the cell's luma block costs the same at every tier of `plan`'s table (a flat
   * block, say), so that it has nothing to give.
   */
  fixedCells(plan: JpegPlan): Uint8Array {
    const { cellsX, cellsY } = this;
    const { tierCount } = this.tuning;
    const luma = this.components[0];
    const bits = plan.tierSet.tiers[0].bits;
    const out = new Uint8Array(cellsX * cellsY);
    for (let cy = 0; cy < cellsY; cy++) {
      for (let cx = 0; cx < cellsX; cx++) {
        const o = (cy * luma.bw + cx) * tierCount;
        out[cy * cellsX + cx] = bits[o] <= bits[o + tierCount - 1] ? 1 : 0;
      }
    }
    return out;
  }

  /**
   * RGB -> YCbCr -> DCT for the MCUs in [mx0, mx1) x [my0, my1). Edge MCUs are padded by repeating
   * the last row and column.
   */
  private transform(mx0: number, my0: number, mx1: number, my1: number): void {
    const { width, height, mcuSize, lumaSampling: hs } = this;
    const rgba = this.image.data;
    const [luma, cbGrid, crGrid] = this.components;
    const lum = new Float32Array(mcuSize * mcuSize);
    const cb = new Float32Array(64);
    const cr = new Float32Array(64);
    const block = new Float32Array(64);
    const share = 1 / (hs * hs);
    const shift = hs - 1;
    for (let my = my0; my < my1; my++) {
      for (let mx = mx0; mx < mx1; mx++) {
        cb.fill(0);
        cr.fill(0);
        let sum = 0;
        for (let yy = 0; yy < mcuSize; yy++) {
          const row = Math.min(my * mcuSize + yy, height - 1) * width;
          const chromaRow = (yy >> shift) * 8;
          for (let xx = 0; xx < mcuSize; xx++) {
            const p = (row + Math.min(mx * mcuSize + xx, width - 1)) * 4;
            const r = rgba[p];
            const g = rgba[p + 1];
            const b = rgba[p + 2];
            sum = checksum(sum, r | (g << 8) | (b << 16));
            lum[yy * mcuSize + xx] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
            const ci = chromaRow + (xx >> shift);
            cb[ci] += (-0.168736 * r - 0.331264 * g + 0.5 * b) * share;
            cr[ci] += (0.5 * r - 0.418688 * g - 0.081312 * b) * share;
          }
        }
        this.read[my * this.mcusX + mx] = sum;
        for (let v = 0; v < hs; v++) {
          for (let h = 0; h < hs; h++) {
            for (let y = 0; y < 8; y++) {
              const src = (v * 8 + y) * mcuSize + h * 8;
              for (let x = 0; x < 8; x++) block[y * 8 + x] = lum[src + x];
            }
            fdct8x8(block, luma.coef, ((my * hs + v) * luma.bw + mx * hs + h) * 64);
          }
        }
        const ci = (my * cbGrid.bw + mx) * 64;
        fdct8x8(cb, cbGrid.coef, ci);
        fdct8x8(cr, crGrid.coef, ci);
      }
    }
  }

  private forEachBlock(
    mx0: number,
    my0: number,
    mx1: number,
    my1: number,
    visit: (component: number, block: number) => void,
  ): void {
    this.components.forEach((comp, c) => {
      const f = c === 0 ? this.lumaSampling : 1;
      for (let by = my0 * f; by < my1 * f; by++) {
        for (let bx = mx0 * f; bx < mx1 * f; bx++) visit(c, by * comp.bw + bx);
      }
    });
  }

  /**
   * Tiers for a scale under the current rate model, built on first use, up to date: of every MCU
   * if `whole`, else at least of the sampled ones.
   */
  private tierSetAt(scaleIndex: number, whole: boolean): TierSet {
    let tierSet = this.tierSets.get(scaleIndex);
    if (tierSet) {
      this.tierSets.delete(scaleIndex); // re-inserted below as the most recently used
    } else {
      this.makeRoom();
      tierSet = this.buildTierSet(scaleIndex, whole || !this.sample);
    }
    this.tierSets.set(scaleIndex, tierSet);
    if (!whole) {
      this.freshen(tierSet, this.sample?.mcus);
      return tierSet;
    }
    if (!tierSet.whole) this.makeWhole(tierSet);
    this.freshen(tierSet);
    return tierSet;
  }

  /**
   * Work ahead of need, for when nothing else is asked: fills some of the tiers a plan() would
   * fill first, those of the kept settings nearest to `around` first, up to `mcus` MCUs a call.
   * Plans and files stay the same, as tiers depend on the pixels and the rate model only; no set
   * is built or dropped (a sketch's set made whole is no longer dropped before a plan's). Returns
   * whether more is left.
   */
  prefill(around: number, mcus: number): boolean {
    const settings = [...this.tierSets.keys()].sort(
      (a, b) => Math.abs(a - around) - Math.abs(b - around) || b - a,
    );
    let left = mcus;
    for (const setting of settings) {
      const tierSet = this.tierSets.get(setting) as TierSet;
      if (!tierSet.whole) this.makeWhole(tierSet);
      left -= this.freshen(tierSet, undefined, left);
      if (left <= 0) return true;
    }
    return false;
  }

  /** Marks the MCUs a sketch's tiers leave out as due, so that the next freshen() fills them. */
  private makeWhole(tierSet: TierSet): void {
    // The sampled MCUs are up to date or marked; the others were never filled.
    const { stale } = tierSet;
    for (let m = 0; m < stale.length; m++) {
      if (stale[m] || this.wanted(tierSet, m)) continue;
      stale[m] = 1;
      tierSet.staleCount++;
    }
    tierSet.whole = true;
  }

  /** Below maxTierSets, dropping a sketch's tiers before a plan's, the least recently used first. */
  private makeRoom(): void {
    while (this.tierSets.size >= this.tuning.maxTierSets) {
      let victim = this.tierSets.keys().next().value as number;
      for (const [scaleIndex, tierSet] of this.tierSets) {
        if (!tierSet.whole) {
          victim = scaleIndex;
          break;
        }
      }
      this.tierSets.delete(victim);
    }
  }

  /** Whether `tierSet` keeps the tiers of MCU `m`. */
  private wanted(tierSet: TierSet, m: number): boolean {
    return tierSet.whole || this.sample === null || this.sample.mcus[m] === 1;
  }

  /**
   * Fill the tiers of the MCUs that changed since they were last filled, a run of them at a time;
   * with `only`, of those among the MCUs it marks. With a `limit`, at most that many, from the
   * row the last such call stopped at on (so that each call need not look past the rows filled
   * before), then from the top. Returns how many it filled.
   */
  private freshen(tierSet: TierSet, only?: Uint8Array, limit = Infinity): number {
    if (tierSet.staleCount === 0) return 0;
    const { stale } = tierSet;
    const due = (m: number) => stale[m] === 1 && (!only || only[m] === 1);
    let filled = 0;
    const first = limit === Infinity ? 0 : tierSet.cursor;
    let my = first;
    for (let k = 0; k < this.mcusY && filled < limit; k++) {
      my = (first + k) % this.mcusY;
      const row = my * this.mcusX;
      for (let mx = 0; mx < this.mcusX && filled < limit; ) {
        if (!due(row + mx)) {
          mx++;
          continue;
        }
        let end = mx;
        while (end < this.mcusX && end - mx < limit - filled && due(row + end))
          stale[row + end++] = 0;
        this.fillTiers(tierSet, mx, my, end, my + 1);
        filled += end - mx;
        mx = end;
      }
    }
    if (limit !== Infinity) tierSet.cursor = my;
    if (filled === 0) return 0;
    tierSet.staleCount -= filled;
    tierSet.version++;
    return filled;
  }

  private buildTierSet(scaleIndex: number, whole: boolean): TierSet {
    const { tuning, costs } = this;
    const scale = tuning.scales[scaleIndex];
    const tables = this.shape.map((shape, t) => scaledTable(shape, scale, tuning.dcCap[t]));
    const invQ = tables.map((table) => Float32Array.from(table, (q) => 1 / q));
    // Errors are measured in steps of the reference table, whatever the table in use.
    const u = tables.map((table, t) =>
      Float32Array.from(
        table,
        (q, k) =>
          (t ? this.chromaWeight : 1) * (k ? 1 : tuning.dcWeight[t]) * (q / this.shape[t][k]) ** 2,
      ),
    );
    const lambdas = tierLadder(naturalLambda(scale), tuning.floorThinning, tuning.tierCount);
    const tierSet: TierSet = {
      scaleIndex,
      tables,
      invQ,
      u,
      lambdas,
      costs,
      minAcCost: [2, 3].map((t) => {
        let min = Infinity;
        for (let s = 0; s < 256; s++) if ((s & 15) !== 0 && costs[t][s] < min) min = costs[t][s];
        return min;
      }),
      tiers: this.components.map((comp) => ({
        bits: new Uint16Array(comp.count * tuning.tierCount),
        dist: new Float32Array(comp.count * tuning.tierCount),
        upTo: new Float32Array(comp.count * tuning.tierCount),
      })),
      whole,
      stale: new Uint8Array(this.mcusX * this.mcusY),
      staleCount: 0,
      cursor: 0,
      version: 0,
      curves: [null, null],
    };
    for (let m = 0; m < tierSet.stale.length; m++) {
      if (!this.wanted(tierSet, m)) continue;
      tierSet.stale[m] = 1;
      tierSet.staleCount++;
    }
    return tierSet;
  }

  private fillTiers(tierSet: TierSet, mx0: number, my0: number, mx1: number, my1: number): void {
    const { invQ, u, lambdas, costs, minAcCost } = tierSet;
    const tierCount = lambdas.length;
    const hull = new Int32Array(tierCount);
    this.forEachBlock(mx0, my0, mx1, my1, (c, b) => {
      const comp = this.components[c];
      const t = comp.table;
      const { bits, dist, upTo } = tierSet.tiers[c];
      const o = b * tierCount;
      trellis.prepare(comp.coef, b * 64, invQ[t], u[t], this.tuning.protect[t]);
      for (let k = 0; k < tierCount; k++) {
        trellis.solve(lambdas[k], costs[2 + t], minAcCost[t]);
        bits[o + k] = trellis.result.bits;
        dist[o + k] = trellis.result.distortion;
        if (trellis.result.floor) {
          bits.fill(bits[o + k], o + k + 1, o + tierCount);
          dist.fill(dist[o + k], o + k + 1, o + tierCount);
          break;
        }
      }
      // Lower convex hull of the (bits, distortion) points, in order of falling bits.
      let size = 0;
      for (let k = 0; k < tierCount; k++) {
        const R = bits[o + k];
        const D = dist[o + k];
        upTo[o + k] = -1;
        // Skip points that cost at least as much as the previous vertex (equal or, rarely, out of
        // order), and drop vertices the new point dominates.
        if (size > 0 && R >= bits[o + hull[size - 1]]) continue;
        while (size > 0 && D <= dist[o + hull[size - 1]]) size--;
        while (size > 1) {
          const a = o + hull[size - 2];
          const m = o + hull[size - 1];
          // Drop m if it lies on or above the chord from a to the new point.
          if ((dist[m] - dist[a]) * (bits[m] - R) >= (D - dist[m]) * (bits[a] - bits[m])) size--;
          else break;
        }
        hull[size++] = k;
      }
      for (let i = 0; i < size; i++) {
        const a = o + hull[i];
        const next = o + hull[i + 1];
        upTo[a] = i === size - 1 ? Infinity : (dist[next] - dist[a]) / (bits[a] - bits[next]);
      }
    });
  }

  /**
   * The AC part of the plan at every grid multiplier, over all blocks or (`sampled`) over the
   * sampled ones scaled up to the image: each block's tier thresholds (lambda / weight at which it
   * moves to its next coarser tier) binned once, then summed. Kept until the tiers or the weights
   * change.
   */
  private acCurve(tierSet: TierSet, sampled: boolean): Curve {
    const slot = sampled ? 1 : 0;
    const kept = tierSet.curves[slot];
    if (kept && kept.version === tierSet.version && kept.weights === this.weightsVersion) {
      return kept;
    }
    const tierCount = tierSet.lambdas.length;
    const bitsSaved = new Float64Array(GRID_SIZE + 1);
    const distAdded = new Float64Array(GRID_SIZE + 1);
    let finestBits = 0;
    let finestDist = 0;
    for (let c = 0; c < 3; c++) {
      const { count, invWeight, logInvWeight } = this.components[c];
      const { bits, dist, upTo } = tierSet.tiers[c];
      const blocks = sampled ? this.sample?.blocks[c] : undefined;
      const n = blocks ? blocks.length : count;
      for (let i = 0; i < n; i++) {
        const b = blocks ? blocks[i] : i;
        const o = b * tierCount;
        const weight = 1 / invWeight[b];
        let k = 0;
        while (upTo[o + k] < 0) k++; // tiers off the hull are never chosen
        finestBits += bits[o + k];
        finestDist += dist[o + k] * weight;
        while (upTo[o + k] !== Infinity) {
          let next = k + 1;
          while (upTo[o + next] < 0) next++;
          // At grid points above the threshold the block is past tier k.
          const threshold = upTo[o + k] > 0 ? Math.log2(upTo[o + k]) - logInvWeight[b] : -Infinity;
          const j = gridAbove(threshold);
          bitsSaved[j] += bits[o + k] - bits[o + next];
          distAdded[j] += (dist[o + next] - dist[o + k]) * weight;
          k = next;
        }
      }
    }
    const scale = sampled && this.sample ? 1 / this.sample.share : 1;
    const curve: Curve = {
      version: tierSet.version,
      weights: this.weightsVersion,
      bits: new Float64Array(GRID_SIZE),
      dist: new Float64Array(GRID_SIZE),
    };
    let bitsAt = finestBits;
    let distAt = finestDist;
    for (let j = 0; j < GRID_SIZE; j++) {
      bitsAt -= bitsSaved[j];
      distAt += distAdded[j];
      curve.bits[j] = bitsAt * scale;
      curve.dist[j] = distAt * scale;
    }
    tierSet.curves[slot] = curve;
    return curve;
  }

  /**
   * The finest grid multiplier at which `sizeAt` fits `targetBits`, or the coarsest if none does.
   * `sizeAt(j)` is the exact size at grid point j; `acBits` its AC part, exact or estimated. The
   * DC part moves little with the multiplier: guess it at the table's natural one, place the
   * multiplier on the AC curve, and correct with exact evaluations. The rounds are fixed, so the
   * answer is the same however often it is asked for. Returns with sizeAt() last called at j.
   */
  private settle(
    tierSet: TierSet,
    acBits: Float64Array,
    targetBits: number,
    sizeAt: (j: number) => number,
  ): { j: number; bits: number } {
    const last = GRID_SIZE - 1;
    /** The finest grid point at which the AC curve and `dcBits` fit. */
    const fitting = (dcBits: number) => finestFitting(acBits, targetBits - dcBits);
    const dc = this.components.map((c) => new Int16Array(c.count));
    const natural = naturalLambda(this.scaleOf(tierSet.scaleIndex));
    let j = Math.min(last, fitting(this.chooseDcs(tierSet, natural, dc).bits));
    let bits = sizeAt(j);
    for (let round = 0; round < DC_ROUNDS; round++) {
      if (bits > targetBits) {
        if (j === last) break;
        // Coarser: at least one grid step, more if the curve says so with this DC.
        j = Math.min(last, Math.max(j + 1, fitting(bits - acBits[j])));
        bits = sizeAt(j);
        continue;
      }
      // Finer, if the curve says it fits with this DC.
      const finer = fitting(bits - acBits[j]);
      if (finer >= j) break;
      const finerBits = sizeAt(finer);
      if (finerBits > targetBits) {
        // The DC grew on the way there. Points in between may still fit: halve the gap.
        let fails = finer;
        let evaluated = finer;
        while (j - fails > 1) {
          const middle = (j + fails) >> 1;
          const middleBits = sizeAt(middle);
          evaluated = middle;
          if (middleBits <= targetBits) {
            j = middle;
            bits = middleBits;
          } else {
            fails = middle;
          }
        }
        if (evaluated !== j) bits = sizeAt(j);
        break;
      }
      j = finer;
      bits = finerBits;
    }
    // Still too big after the rounds: walk on, one evaluation per step, until it fits.
    while (bits > targetBits && j < last) {
      j = Math.min(last, Math.max(j + 1, fitting(bits - acBits[j])));
      bits = sizeAt(j);
    }
    return { j, bits };
  }

  /** Each block's tier at `lambda`, into `into`; returns their AC bits. */
  private pickTiers(tierSet: TierSet, lambda: number, into: Uint8Array[]): number {
    const tierCount = tierSet.lambdas.length;
    let bits = 0;
    for (let c = 0; c < 3; c++) {
      const { invWeight, count } = this.components[c];
      const { bits: ac, upTo } = tierSet.tiers[c];
      const out = into[c];
      for (let b = 0, o = 0; b < count; b++, o += tierCount) {
        const scaled = lambda * invWeight[b];
        let k = 0;
        while (upTo[o + k] < scaled) k++;
        out[b] = k;
        bits += ac[o + k];
      }
    }
    return bits;
  }

  /** chooseDc() for every component. */
  private chooseDcs(
    tierSet: TierSet,
    lambda: number,
    into: Int16Array[],
  ): { bits: number; distortion: number } {
    let bits = 0;
    let distortion = 0;
    for (let c = 0; c < 3; c++) {
      const chosen = this.chooseDc(tierSet, c, lambda, into[c]);
      bits += chosen.bits;
      distortion += chosen.distortion;
    }
    return { bits, distortion };
  }

  /** Tier per block and DC levels for a payload of at most `targetBits`, as close as it gets. */
  private allocate(tierSet: TierSet, targetBits: number): JpegPlan {
    const tierCount = tierSet.lambdas.length;
    const tier = this.components.map((c) => new Uint8Array(c.count));
    const dc = this.components.map((c) => new Int16Array(c.count));
    const acBits = this.acCurve(tierSet, false).bits;
    let dcBits = 0;
    let dcDistortion = 0;
    const settled = this.settle(tierSet, acBits, targetBits, (j) => {
      const chosen = this.chooseDcs(tierSet, gridLambda(j), dc);
      dcBits = chosen.bits;
      dcDistortion = chosen.distortion;
      return this.pickTiers(tierSet, gridLambda(j), tier) + chosen.bits;
    });
    const { j } = settled;
    let { bits } = settled;
    let lambda = gridLambda(j);
    const saturated = j === 0 && bits <= targetBits;
    const starved = bits > targetBits;

    if (!saturated && !starved) {
      // Between two grid points the size can jump: blocks that are alike change tier together,
      // and so do their DC levels. Keep the DC levels and spend what is left on AC: every block
      // at its tier for the finest grid point that fits, then some at the next finer one, in an
      // order that spreads them over the image.
      const finer = this.components.map((c) => new Uint8Array(c.count));
      let at = j;
      const bulk = finestFitting(acBits, targetBits - dcBits);
      if (bulk < j) {
        const ac = this.pickTiers(tierSet, gridLambda(bulk), finer);
        if (ac + dcBits <= targetBits) {
          for (let c = 0; c < 3; c++) tier[c].set(finer[c]);
          bits = ac + dcBits;
          at = bulk;
        }
      }
      this.pickTiers(tierSet, gridLambda(Math.max(0, at - 1)), finer);
      const before = bits;
      const total = this.components[0].count + 2 * this.components[1].count;
      const lumaCount = this.components[0].count;
      const chromaCount = this.components[1].count;
      const stride = total % 7919 === 0 ? 7907 : 7919;
      for (let i = 0, k = 0; i < total; i++, k = (k + stride) % total) {
        const c = k < lumaCount ? 0 : k < lumaCount + chromaCount ? 1 : 2;
        const b = c === 0 ? k : c === 1 ? k - lumaCount : k - lumaCount - chromaCount;
        if (finer[c][b] === tier[c][b]) continue;
        const ac = tierSet.tiers[c].bits;
        const extra = ac[b * tierCount + finer[c][b]] - ac[b * tierCount + tier[c][b]];
        if (bits + extra > targetBits) continue;
        tier[c][b] = finer[c][b];
        bits += extra;
      }
      // The multiplier the AC ended up at: that of its grid point, moved towards the next finer
      // one by the share of the step taken.
      if (at > 0) {
        const step = acBits[at - 1] - acBits[at];
        const share = step > 0 ? Math.min(1, (bits - before) / step) : 0;
        lambda = gridLambda(at) * (gridLambda(at - 1) / gridLambda(at)) ** share;
      } else {
        lambda = gridLambda(0);
      }
    }

    let distortion = dcDistortion;
    for (let c = 0; c < 3; c++) {
      const dist = tierSet.tiers[c].dist;
      const { invWeight, count } = this.components[c];
      for (let b = 0; b < count; b++) distortion += dist[b * tierCount + tier[c][b]] / invWeight[b];
    }
    return {
      setting: tierSet.scaleIndex,
      bits,
      distortion,
      saturated,
      starved,
      lambda,
      tier,
      dc,
      tierSet,
    };
  }

  /**
   * DC levels of one component, greedy in coding order: a block may move its DC towards the
   * previous block's, by at most `dcSlack` steps, when the bits saved outweigh the weighted error.
   */
  private chooseDc(
    tierSet: TierSet,
    c: number,
    lambda: number,
    out: Int16Array,
  ): { bits: number; distortion: number } {
    const comp = this.components[c];
    const t = comp.table;
    const invQ0 = tierSet.invQ[t][0];
    const u0 = tierSet.u[t][0];
    const cost = tierSet.costs[t];
    const slack = this.tuning.dcSlack;
    const { coef, invWeight, order } = comp;
    let bits = 0;
    let distortion = 0;
    let previous = 0;
    for (let i = 0; i < order.length; i++) {
      const b = order[i];
      const a = coef[b * 64] * invQ0;
      const wu = u0 / invWeight[b];
      const exact = Math.round(a);
      const diff = exact - previous;
      let size = bitLength(diff < 0 ? -diff : diff);
      let bestLevel = exact;
      let bestSize = size;
      let bestDistortion = wu * (a - exact) * (a - exact);
      let best = bestDistortion + lambda * (cost[size] + size);
      while (size > 0) {
        // The level nearest to `exact` whose difference has a shorter size category.
        size--;
        const reach = (1 << size) - 1;
        const level = diff > 0 ? previous + reach : previous - reach;
        if (Math.abs(level - exact) > slack) break;
        const d = wu * (a - level) * (a - level);
        if (d >= best) break;
        const total = d + lambda * (cost[size] + size);
        if (total < best) {
          best = total;
          bestLevel = level;
          bestSize = size;
          bestDistortion = d;
        }
      }
      bits += cost[bestSize] + bestSize;
      distortion += bestDistortion;
      out[b] = bestLevel;
      previous = bestLevel;
    }
    return { bits, distortion };
  }

  /** Quantised levels for a plan: 64 per block, zigzag order. Blocks whose tier did not change
   *  since the previous call are reused. */
  private quantise(plan: JpegPlan): { levels: Int16Array[]; last: Uint8Array[] } {
    const { tierSet } = plan;
    if (!this.levelCache || this.levelCache.tierSet !== tierSet) {
      this.levelCache = {
        tierSet,
        levels: this.components.map((c) => new Int16Array(c.count * 64)),
        tier: this.components.map((c) => new Uint8Array(c.count).fill(UNSET_TIER)),
        last: this.components.map((c) => new Uint8Array(c.count)),
      };
    }
    const cache = this.levelCache;
    this.components.forEach((comp, c) => {
      const t = comp.table;
      const levels = cache.levels[c];
      const cachedTier = cache.tier[c];
      const last = cache.last[c];
      const tier = plan.tier[c];
      const dc = plan.dc[c];
      const cost = tierSet.costs[2 + t];
      for (let b = 0; b < comp.count; b++) {
        if (cachedTier[b] !== tier[b]) {
          trellis.prepare(comp.coef, b * 64, tierSet.invQ[t], tierSet.u[t], this.tuning.protect[t]);
          trellis.solve(tierSet.lambdas[tier[b]], cost, tierSet.minAcCost[t], levels, b * 64);
          cachedTier[b] = tier[b];
          last[b] = trellis.result.last;
        }
        levels[b * 64] = dc[b];
      }
    });
    return cache;
  }
}
