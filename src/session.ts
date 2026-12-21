// One image, one byte limit: choose the output size, then turn documents into files that fit.
//
//   const opened = openSession(source, { budgetBytes: 100_000 });
//   if (opened.ok) {
//     const result = opened.session.encode(doc);     // again after every edit; only the change is redone
//     if (result.ok) save(result.bytes);
//   }
//
// The size is settled when the session opens, on the unedited image, and stays: an edit never
// changes the size of the picture under the user's brush. For another limit or size, open another
// session; documents carry over, they are in source pixels.
//
// openSessionSteps() and Session.encodeSteps() are the same calls cut into steps, for a Worker
// (see steps.ts and worker/serve.ts).

import { type FitState, fitSteps, newFitState } from './budget/fit.ts';
import { checkDoc, type EditDoc, EMPTY_DOC, type Region } from './edit/document.ts';
import { RegionRenderer } from './edit/render.ts';
import { contains, differingRects, type Rect, type RgbaImage } from './image.ts';
import {
  DEFAULT_TUNING,
  JpegCodec,
  type JpegEncoded,
  type JpegPlan,
  type JpegTuning,
  MAX_SIDE,
  type RateModel,
  SCALE_STEP,
  type Subsampling,
} from './jpeg/codec.ts';
import { blockiness, toLuma } from './metrics.ts';
import { resize } from './resize.ts';
import { finish, type Steps } from './steps.ts';

export interface Size {
  width: number;
  height: number;
}

export interface SessionOptions {
  /** The file may not be larger than this. */
  budgetBytes: number;
  /** 'auto' (default): the largest size on the ladder that the limit serves well. */
  size?: 'auto' | Size;
  subsampling?: Subsampling;
  /** Weight of a cell in a focus region of full strength against an untouched one. */
  focusWeight?: number;
  /**
   * How many times less than an untouched cell a cell weighs under the `coarse` method at full
   * strength. Such cells are out of the blockiness limit, as mosaic squares are: their blocks get
   * as coarse as their weight takes them, and that weight never gives way.
   */
  coarseWeight?: number;
  /** Unused bytes to settle for; smaller costs more encodes. Default: acceptedSlack(). */
  slackBytes?: number;
  tuning?: Partial<JpegTuning>;
  /**
   * Size of the picture the documents' coordinates refer to, when the source given is a scaled
   * copy of it (a quick preview from a smaller copy). inspect() and the costliest tiles use it
   * too. Default: the source's own size.
   */
  documentSize?: Size;
}

export const DEFAULT_FOCUS_WEIGHT = 16;
export const DEFAULT_COARSE_WEIGHT = 16;
/** Sizes tried by 'auto': the source size times 2^(-i/4). */
const SIZE_STEP = 2 ** -0.25;
/** 'auto' does not go below this longer side (or the source's, if that is smaller). */
export const MIN_AUTO_SIDE = 96;
/** Largest output: coefficient and tier caches grow with it. */
export const MAX_OUTPUT_PIXELS = 16e6;
/**
 * 'auto' takes a size only if the limit does not force more thinning than this at the coarsest
 * table. Beyond it, the same bytes look better on fewer pixels.
 */
export const STRAINED_THINNING = 1.8;
/**
 * Blockiness ratio (metrics.ts) that the regions' weights may not push the part of the picture
 * outside the focus regions past. Coarse background cells are out of it (see coarseWeight).
 */
export const BLOCKINESS_LIMIT = 3;
/** Above the limit is only held against the encoder when it is this many times what the edited
 *  picture shows on the same grid before encoding. */
const OWN_GRID_MARGIN = 1.5;
/**
 * Shares of the focus weight tried, as exponents, until the limit holds: quarters, then halving
 * below a quarter, so that focus weights under 2 are tried before none (16 ** 0.125 = 1.41,
 * 16 ** 0.0625 = 1.19).
 */
export const WEIGHT_EFFECTS: readonly number[] = [1, 0.75, 0.5, 0.25, 0.125, 0.0625, 0];
/** Luma PSNR from which a region counts as showing what the source has. */
export const FAITHFUL_PSNR = 40;
/** Share of the cells outside the focus regions at their floor from which the rest of the image
 *  has nothing left to give. */
export const EXHAUSTED_SHARE = 0.9;
/** Results kept for documents met before, so that undo and redo need no new encode. */
export const KEPT_RESULTS = 8;

export type OpenFailure =
  | { ok: false; reason: 'invalid-budget' }
  | { ok: false; reason: 'invalid-size' }
  | {
      ok: false;
      reason: 'below-minimum';
      /** Smallest file possible, at the size given below. */
      minBytes: number;
      width: number;
      height: number;
    };

export interface Tile extends Rect {
  /** Estimated bytes spent inside the tile. */
  bytes: number;
}

export type EncodeResult =
  | {
      ok: true;
      bytes: Uint8Array;
      width: number;
      height: number;
      /**
       * More of the limit is left than the slack, because more bytes would not help: no other
       * quantisation table does better within the limit. At the finest table (tableScale) the
       * picture is as good as this size and format allow.
       */
      saturated: boolean;
      /** The limit is tight for this size; a smaller size would look better. */
      strained: boolean;
      /** Share of the cells outside the focus regions that are at their floor, flat cells left out
       *  (they have nothing to give): 1 = the rest of the image has given all it can. */
      yielded: number;
      /**
       * How much of the regions' weights is in effect, as an exponent: 1 = all of it. Less when
       * the picture outside the focus regions reached the blockiness limit and the weights had to
       * give way.
       */
      weightEffect: number;
      /**
       * A focus region is there and the limit has no room for it: its weight was cut
       * (`weightEffect` < 1), or the rest of the image is at its floor (`yielded` of
       * EXHAUSTED_SHARE or more); and the focus regions could look better (their luma PSNR
       * against the edited picture is under FAITHFUL_PSNR, and the result is not saturated). What
       * helps is a larger limit, or marking more of the rest as background.
       */
      noRoom: boolean;
      /** Real encodes this call took. */
      encodes: number;
      /** Scale of the quantisation table in use (1 = the reference table; larger = coarser). */
      tableScale: number;
    }
  | {
      ok: false;
      reason: 'below-minimum';
      /** Smallest file possible for this document at this size. */
      minBytes: number;
      /** Where most bytes go in that smallest file, most expensive first, in source pixels. */
      costliest: Tile[];
    };

export interface RegionReport {
  /**
   * - `faithful`: the region already shows what the source has; more protection changes nothing.
   * - `no-room`: it could look better, but the rest of the image has nothing left to give.
   * - `improvable`: more protection will help.
   */
  verdict: 'faithful' | 'no-room' | 'improvable';
  /** Luma PSNR of the region in the last result, dB. */
  psnr: number;
  /** Standard deviation of the luma within the region's cells: how much detail the source has. */
  detail: number;
  /** Estimated bytes the last result spends in the region. */
  bytes: number;
}

/** One line of the region table. */
export interface RegionRow {
  /** The region's id; null for the pixels that count for no region. */
  id: string | null;
  /** Output pixels that count for it: where regions overlap, a pixel counts for the one that
   *  decides it (see edit/document.ts). */
  pixels: number;
  /** Bytes of the file spent on those pixels. */
  bytes: number;
  /** bytes * 8 / pixels; 0 for no pixels. */
  bitsPerPixel: number;
  /** Luma PSNR of those pixels against the edited picture, dB; NaN for no pixels. */
  psnr: number;
  /**
   * Luma PSNR of the same pixels in the file for the unedited picture (same size and limit, no
   * regions), against the unedited picture: what plain compression gives there. NaN for no pixels.
   */
  uneditedPsnr: number;
}

export interface RegionTable {
  /** One row per region of the document, in its order, then the row with id null. */
  rows: RegionRow[];
  /** Bytes of the file that belong to no pixel: markers and tables. With the rows' bytes it adds
   *  up to the file. */
  headerBytes: number;
}

export interface RateMap {
  cellsX: number;
  cellsY: number;
  /** Bits per pixel in each 8x8 cell of the output, row-major. */
  bitsPerPixel: Float32Array;
}

type CodecOptions = { subsampling?: Subsampling; tuning?: Partial<JpegTuning> };

const codecOptionsOf = ({ subsampling, tuning }: SessionOptions): CodecOptions => ({
  subsampling,
  tuning,
});

interface Built {
  size: Size;
  renderer: RegionRenderer;
  codec: JpegCodec;
}

export class Session {
  readonly width: number;
  readonly height: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly budgetBytes: number;

  /** Both made anew by startOver(). */
  private renderer: RegionRenderer;
  private codec: JpegCodec;
  private readonly codecOptions: CodecOptions;
  private readonly focusWeight: number;
  private readonly coarseWeight: number;
  private readonly slackBytes: number | undefined;
  /**
   * Rate models by coverKey(), most recently used last; the one for no covers (from opening the
   * session) is kept for good. See calibrate().
   */
  private readonly calibrations = new Map<string, Calibration>();
  /** coverKey() of the calibration the codec's rate model is from; null while unknown. */
  private model: string | null = null;
  /** The result for the unedited picture, kept for good: any document that changes nothing gets it. */
  private pristine: Outcome | null = null;
  /** Luma squared error per cell of the result for the unedited picture, as lumaErrorPerCell(). */
  private pristineError: Float32Array | null = null;
  /** Results by docKey(), most recently used last. */
  private readonly outcomes = new Map<string, Outcome>();
  private doc: EditDoc = EMPTY_DOC;
  /**
   * Where the renderer's pixels have changed and the codec has not read them yet. Outlives an
   * encode that is stopped in between: the renderer reports each change once.
   */
  private unread: Rect[] = [];
  private last: Fitted | null = null;
  private shown: RgbaImage | null = null;
  private weights: Float32Array | null = null;
  /** Real encodes since the last result was handed out. */
  private encodes = 0;

  /** @internal Use openSession(). */
  constructor(source: Size, built: Built, options: SessionOptions) {
    this.sourceWidth = source.width;
    this.sourceHeight = source.height;
    this.width = built.size.width;
    this.height = built.size.height;
    this.budgetBytes = options.budgetBytes;
    this.renderer = built.renderer;
    this.codec = built.codec;
    this.codecOptions = codecOptionsOf(options);
    this.focusWeight = options.focusWeight ?? DEFAULT_FOCUS_WEIGHT;
    this.coarseWeight = options.coarseWeight ?? DEFAULT_COARSE_WEIGHT;
    this.slackBytes = options.slackBytes;
  }

  /**
   * Encode `doc` within the limit. The file depends on the document only, not on what was encoded
   * before; relative to the previous call, only what changed is redone, and a document met
   * recently (undo, redo) is not encoded again. Covers not met recently cost one more fit, of the
   * rate model (see calibrate()). Throws TypeError, and leaves the session as it was, if `doc` is
   * not a valid document.
   */
  encode(doc: EditDoc): EncodeResult {
    return finish(this.encodeSteps(doc));
  }

  /**
   * encode() cut into steps (see steps.ts). Between its steps, call nothing else on the session.
   * Stopped before the end (call return() on it), it leaves the session without a result: the
   * next call to finish is the next one to ask about.
   */
  *encodeSteps(doc: EditDoc): Steps<EncodeResult> {
    checkDoc(doc);
    let finished = false;
    try {
      const result = yield* this.encodeChecked(doc);
      finished = true;
      return result;
    } finally {
      if (!finished) {
        this.last = null;
        this.weights = null;
        this.shown = null;
        this.encodes = 0;
      }
    }
  }

  /**
   * encode() for a file to hand out. If it has covers, what the encoder read under them when it
   * made the file is compared with the covers' fill; should anything else be in there, everything
   * is thrown away and the whole picture encoded again (`again`). Throws if that does not help.
   */
  *exportSteps(doc: EditDoc): Steps<{ result: EncodeResult; again: boolean }> {
    const result = yield* this.encodeSteps(doc);
    if (!result.ok || this.coversHold(doc)) return { result, again: false };
    yield* this.startOver();
    const anew = yield* this.encodeSteps(doc);
    if (anew.ok && !this.coversHold(doc))
      throw new Error('export: what a cover hides is still in the file');
    return { result: anew, again: true };
  }

  /** Whether the file for `doc`, encoded last, was made from the covers' fill wherever they reach. */
  private coversHold(doc: EditDoc): boolean {
    const { codec, renderer } = this;
    if (!doc.regions.some((region) => region.treatment.kind === 'cover')) return true;
    const { read } = this.outcomes.get(docKey(doc)) ?? (this.pristine as Outcome);
    return renderer.everyCoveredSquare(codec.mcuSize, (mcu, sum) => read[mcu] === sum);
  }

  /** Back to the session as it opened, with nothing kept but the picture and the size. */
  private *startOver(): Steps<void> {
    this.renderer = new RegionRenderer(this.renderer.original, this.sourceWidth, this.sourceHeight);
    this.codec = new JpegCodec(this.renderer.pixels, this.codecOptions);
    this.calibrations.clear();
    this.outcomes.clear();
    this.model = null;
    this.pristine = null;
    this.pristineError = null;
    this.unread = [];
    this.doc = EMPTY_DOC;
    yield 'transform';
    yield* this.encodeSteps(EMPTY_DOC);
  }

  private *encodeChecked(doc: EditDoc): Steps<EncodeResult> {
    const { codec, renderer } = this;
    this.shown = null;
    for (const rect of renderer.update(doc).pixels) {
      this.unread = [...this.unread.filter((r) => !contains(rect, r)), rect];
    }
    this.doc = doc;
    yield 'render';
    if (this.unread.length > 0) {
      for (const rect of this.unread) codec.refresh(rect);
      this.unread = [];
      yield 'transform';
    }

    const key = docKey(doc);
    // A document that changes nothing gets the file of the unedited picture.
    const known =
      this.outcomes.get(key) ?? (this.pristine && renderer.isPristine() ? this.pristine : null);
    if (known) {
      this.outcomes.delete(key);
      if (key !== '') this.outcomes.set(key, known);
      this.last = known.fitted;
      this.weights = known.weights;
      return known.result.ok ? { ...known.result, encodes: 0 } : known.result;
    }
    const fitted = yield* this.search();
    const outcome = {
      fitted,
      weights: this.weights as Float32Array,
      result: this.result(fitted),
      read: codec.readChecksums(),
    };
    if (key === '') {
      if (!this.pristine) {
        this.pristine = outcome;
        this.pristineError = codec.lumaErrorPerCell(fitted.plan);
      }
    } else {
      this.outcomes.set(key, outcome);
      if (this.outcomes.size > KEPT_RESULTS) {
        this.outcomes.delete(this.outcomes.keys().next().value as string);
      }
    }
    return outcome.result;
  }

  /**
   * The weights in full; if that pushes the rest of the picture past the blockiness limit, the
   * largest share of them that does not. The last entry is no weights at all and always stands.
   */
  private *search(): Steps<Fitted> {
    const calibrated = yield* this.useCalibration();
    // Only when the session opens: the unedited picture's file is its calibration's own.
    if (calibrated && this.renderer.isPristine()) return calibrated;
    const ladder = this.ladder();
    let fitted = yield* this.fitWeighted(ladder[0]);
    if (fitted.ok && (yield* this.restTooBlocky(fitted))) {
      let low = 1;
      let high = ladder.length - 1;
      while (low < high) {
        const middle = (low + high) >> 1;
        fitted = yield* this.fitWeighted(ladder[middle]);
        if (fitted.ok && (yield* this.restTooBlocky(fitted))) low = middle + 1;
        else high = middle;
      }
      // The codec is left as the last fit made it, which may be another than the one that stands.
      fitted =
        this.last?.weightEffect === ladder[high]
          ? this.last
          : yield* this.fitWeighted(ladder[high]);
    }
    this.shown = null;
    return fitted;
  }

  /**
   * Give the codec the rate model for the covers of the document: the one it has, one kept from
   * before, or a new one (see calibrate()). For a new one, returns the fit that made it.
   */
  private *useCalibration(): Steps<Fitted | null> {
    const covers = coverKey(this.doc);
    if (this.model === covers) return null;
    const known = this.calibrations.get(covers);
    if (!known) return yield* this.calibrate(covers);
    this.codec.useRateModel(known.model);
    this.model = covers;
    if (covers !== '') {
      this.calibrations.delete(covers);
      this.calibrations.set(covers, known);
    }
    return null;
  }

  /**
   * The shares of the focus weight to try, strongest first; the last is none. The lighter weight
   * of coarse background regions is out of the limit (see SessionOptions.coarseWeight): it pushes
   * nothing towards it, and stays.
   */
  private ladder(): number[] {
    return this.renderer.emphasis.some((e) => e > 0) ? [...WEIGHT_EFFECTS] : [1];
  }

  /**
   * Fit the codec's rate model (the code lengths it estimates sizes and chooses coefficients by)
   * to the picture with the covers of the document filled in and nothing else, with no weights:
   * the fit that opening the session makes on the unedited picture, made again on what is left of
   * it once the covers hide what they hide. So the rate model, and through it the file, depends
   * on nothing a cover hides; and on nothing but the covers, so that the file for a document does
   * not depend on the documents encoded before it. Every other fit starts from where this one
   * ended and leaves the rate model alone. Returns this fit's own result.
   */
  private *calibrate(covers: string): Steps<Fitted> {
    const { codec, renderer } = this;
    const filled = renderer.coverFilled();
    // The codec reads the cover-filled picture where background regions changed it, meanwhile.
    const treated = differingRects(renderer.pixels, filled, 16);
    this.model = null;
    try {
      if (treated.length > 0) {
        codec.setImage(filled);
        for (const rect of treated) codec.refresh(rect);
        yield 'transform';
      }
      codec.useRateModel(null);
      const state = newFitState();
      const unweighted = new Float32Array(codec.cellsX * codec.cellsY).fill(1);
      const fitted = yield* this.fit(1, unweighted, state, true);
      this.calibrations.set(covers, { model: codec.rateModel(), state: { ...state } });
      if (this.calibrations.size > KEPT_RESULTS) {
        const oldest = [...this.calibrations.keys()].find((k) => k !== '' && k !== covers);
        if (oldest !== undefined) this.calibrations.delete(oldest);
      }
      this.model = covers;
      return fitted;
    } finally {
      if (treated.length > 0) {
        codec.setImage(renderer.pixels);
        for (const rect of treated) codec.refresh(rect);
      }
    }
  }

  /** One fit with `weightEffect` of the focus weight, from where the calibration ended; becomes the
   *  session's last result. */
  private *fitWeighted(weightEffect: number): Steps<Fitted> {
    const weights = this.renderer.cellWeights(this.focusWeight ** weightEffect, this.coarseWeight);
    const calibration = this.calibrations.get(this.model as string) as Calibration;
    return yield* this.fit(weightEffect, weights, { ...calibration.state }, false);
  }

  /** One fit; becomes the session's last result. */
  private *fit(
    weightEffect: number,
    weights: Float32Array,
    state: FitState,
    adopt: boolean,
  ): Steps<Fitted> {
    this.weights = weights;
    this.codec.setWeights(weights);
    const fit = yield* fitSteps(this.codec, this.budgetBytes, state, {
      slackBytes: this.slackBytes,
      adopt,
    });
    if (!fit.ok && fit.reason === 'invalid-budget')
      throw new RangeError('the session was opened with a valid limit');
    this.encodes += fit.encodes;
    this.shown = null;
    // What later questions about this result need, taken now: the codec's tiers change with the
    // next edit.
    const known = {
      weightEffect,
      plan: fit.plan,
      cellBits: this.codec.bitsPerCell(fit.plan),
      yielded: this.yielded(fit.plan),
    };
    this.last = fit.ok
      ? { ok: true, ...known, saturated: fit.saturated, encoded: fit.encoded }
      : { ok: false, ...known, saturated: false, minBytes: fit.minBytes };
    return this.last;
  }

  private result(fitted: Fitted): EncodeResult {
    const encodes = this.encodes;
    this.encodes = 0;
    if (!fitted.ok) {
      return {
        ok: false,
        reason: 'below-minimum',
        minBytes: fitted.minBytes,
        costliest: this.costliest(),
      };
    }
    const { codec } = this;
    const { yielded } = fitted;
    return {
      ok: true,
      bytes: fitted.encoded.bytes,
      width: this.width,
      height: this.height,
      saturated: fitted.saturated,
      strained: isStrained(codec, fitted.plan),
      yielded,
      weightEffect: fitted.weightEffect,
      noRoom: this.noRoom(fitted, yielded),
      encodes,
      tableScale: codec.scaleOf(fitted.plan.setting),
    };
  }

  /** See EncodeResult.noRoom. */
  private noRoom(fitted: Fitted, yielded: number): boolean {
    const { emphasis } = this.renderer;
    if (fitted.saturated || !emphasis.some((e) => e > 0)) return false;
    if (!(fitted.weightEffect < 1 || yielded >= EXHAUSTED_SHARE)) return false;
    // Focus regions that already show what the source has need no room.
    const error = this.codec.lumaErrorPerCell(fitted.plan);
    let sum = 0;
    let cells = 0;
    for (let c = 0; c < error.length; c++) {
      if (emphasis[c] === 0) continue;
      sum += error[c];
      cells++;
    }
    return sum > 0 && 10 * Math.log10((255 * 255 * cells) / sum) < FAITHFUL_PSNR;
  }

  /**
   * Whether the weights have pushed the picture outside the focus regions past the blockiness
   * limit. Measured on the decoded pixels against the edited picture, over every pixel whose cell
   * weighs as an untouched one: background regions that change pixels count as what their method
   * made of them, so marking something as blurred frees bytes only by making it cheaper to code.
   * Left out are pixels that are one colour per square by request (a solid cover, a mosaic), and
   * the cells a coarse region makes lighter: their steps are asked for. Only looked at when that
   * part is thinned beyond what plain compression does, the one case in which cutting the weights
   * can help.
   */
  private *restTooBlocky(fitted: Fitted): Steps<boolean> {
    const { codec, renderer, weights, width, height } = this;
    if (!weights || weights.every((w) => w === 1)) return false;
    if (codec.thinningOf(fitted.plan) <= STRAINED_THINNING) return false;
    // Cells the limit is about: neither focus weight nor the lighter weight of a coarse region.
    const counts = (w: number) => w === 1;
    const { cellsX } = codec;
    const { owner } = renderer;
    const flat = renderer.flatSlots();
    const rest = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      const row = (y >> 3) * cellsX;
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (counts(weights[row + (x >> 3)]) && !flat[owner[i]]) rest[i] = 1;
      }
    }
    const decoded = codec.lumaPlane(fitted.plan);
    yield 'check';
    const shown = blockiness(decoded.plane, width, height, rest, decoded.stride);
    if (!(shown > BLOCKINESS_LIMIT)) return false;
    // Tiles, pixel art, a screenshot of a grid: a picture may sit on the 8-pixel grid by itself.
    const asked = blockiness(toLuma(renderer.pixels), width, height, rest);
    return shown > asked * OWN_GRID_MARGIN;
  }

  /** What opening the session gave: the file for the unedited picture. */
  pristineResult(): EncodeResult & { ok: true } {
    const result = this.pristine?.result;
    if (!result?.ok) throw new Error('pristineResult: no file for the unedited picture');
    return { ...result, encodes: 0 };
  }

  /**
   * Work ahead of the next encode(), for when nothing else is asked: fills tiers the next fit is
   * likely to need (see JpegCodec.prefill()), at most `mcus` MCUs of them a call. Results stay the
   * same. Returns whether more is left. Not between the steps of encodeSteps().
   */
  prefill(mcus: number): boolean {
    const last = this.last;
    return last !== null && this.codec.prefill(last.plan.setting, mcus);
  }

  /** The pixels the encoder was last asked to reproduce: the image at output size with the
   *  document applied. Valid until the next encode(). */
  edited(): RgbaImage {
    return this.renderer.pixels;
  }

  /** The pixels a decoder shows for the last encode() (for a failed one: its smallest file). */
  preview(): RgbaImage {
    this.shown ??= this.codec.reconstruct(this.lastFit().plan);
    return this.shown;
  }

  /**
   * Where the bytes of the last encode() went, for a map over the picture: bits per pixel in each
   * 8x8 cell. Scaled so that the cells add up to the file without its header.
   */
  rateMap(): RateMap {
    const { cellsX, cellsY } = this.codec;
    const bits = this.cellBits();
    for (let cy = 0; cy < cellsY; cy++) {
      const rows = Math.min(8, this.height - cy * 8);
      for (let cx = 0; cx < cellsX; cx++) {
        bits[cy * cellsX + cx] /= rows * Math.min(8, this.width - cx * 8);
      }
    }
    return { cellsX, cellsY, bitsPerPixel: bits };
  }

  /** Where the bytes of the last encode() went, by region of the document it was given. */
  regionTable(): RegionTable {
    const { renderer, codec, width, height } = this;
    const { cellsX } = codec;
    const fitted = this.lastFit();
    const bits = this.cellBits();
    const error = codec.lumaErrorPerCell(fitted.plan);
    const unedited = this.pristineError ?? error;
    const pixels = new Float64Array(renderer.slotCount);
    const spent = new Float64Array(renderer.slotCount);
    const squared = new Float64Array(renderer.slotCount);
    const plain = new Float64Array(renderer.slotCount);
    for (let y = 0; y < height; y++) {
      const row = (y >> 3) * cellsX;
      const rows = Math.min(8, height - (y & ~7));
      for (let x = 0; x < width; x++) {
        const slot = renderer.owner[y * width + x];
        const cell = row + (x >> 3);
        pixels[slot]++;
        spent[slot] += bits[cell] / (rows * Math.min(8, width - (x & ~7)));
        squared[slot] += error[cell];
        plain[slot] += unedited[cell];
      }
    }
    const psnrOf = (count: number, sum: number) =>
      count === 0 ? Number.NaN : sum === 0 ? Infinity : 10 * Math.log10((255 * 255 * count) / sum);
    const row = (id: string | null, slot: number): RegionRow => ({
      id,
      pixels: pixels[slot],
      bytes: spent[slot] / 8,
      bitsPerPixel: pixels[slot] ? spent[slot] / pixels[slot] : 0,
      psnr: psnrOf(pixels[slot], squared[slot]),
      uneditedPsnr: psnrOf(pixels[slot], plain[slot]),
    });
    return {
      rows: [...this.doc.regions.map((r) => row(r.id, renderer.slotOf(r.id))), row(null, 0)],
      headerBytes: fitted.ok ? fitted.encoded.overheadBytes : 0,
    };
  }

  /**
   * Bits the last encode() spent on each cell: the codec's estimate, scaled to what the file's
   * entropy-coded data really came to (the estimate itself for a file that did not fit).
   */
  private cellBits(): Float32Array {
    const fitted = this.lastFit();
    const bits = fitted.cellBits.slice();
    if (!fitted.ok) return bits;
    let estimated = 0;
    for (const b of bits) estimated += b;
    const coded = (fitted.encoded.bytes.length - fitted.encoded.overheadBytes) * 8;
    const factor = estimated > 0 ? coded / estimated : 0;
    for (let c = 0; c < bits.length; c++) bits[c] *= factor;
    return bits;
  }

  /**
   * The most expensive areas outside the focus regions: candidates for a background region or a
   * cover. Tiles are 64 output pixels square, reported in source pixels, most expensive first.
   */
  costliest(count = 5): Tile[] {
    const { cellsX, cellsY } = this.codec;
    const bits = this.lastFit().cellBits;
    const { emphasis } = this.renderer;
    const tiles: Tile[] = [];
    for (let ty = 0; ty < cellsY; ty += 8) {
      for (let tx = 0; tx < cellsX; tx += 8) {
        let sum = 0;
        let guarded = 0;
        let cells = 0;
        for (let cy = ty; cy < Math.min(cellsY, ty + 8); cy++) {
          for (let cx = tx; cx < Math.min(cellsX, tx + 8); cx++) {
            sum += bits[cy * cellsX + cx];
            guarded += emphasis[cy * cellsX + cx];
            cells++;
          }
        }
        if (guarded > cells / 2) continue;
        tiles.push({ ...this.toSource(tx * 8, ty * 8, tx * 8 + 64, ty * 8 + 64), bytes: sum / 8 });
      }
    }
    return tiles.sort((a, b) => b.bytes - a.bytes).slice(0, count);
  }

  /** How a rectangle (in source pixels) fares in the last encode(), and whether a focus region
   *  there can help. */
  inspect(region: Rect): RegionReport {
    const fitted = this.lastFit();
    const { plan } = fitted;
    const { cellsX, cellsY } = this.codec;
    const sx = this.width / this.sourceWidth;
    const sy = this.height / this.sourceHeight;
    const cx0 = Math.max(0, Math.floor((region.x0 * sx) / 8));
    const cy0 = Math.max(0, Math.floor((region.y0 * sy) / 8));
    const cx1 = Math.min(cellsX, Math.ceil((region.x1 * sx) / 8));
    const cy1 = Math.min(cellsY, Math.ceil((region.y1 * sy) / 8));
    const error = this.codec.lumaErrorPerCell(plan);
    const detail = this.codec.lumaDetailPerCell();
    const bits = fitted.cellBits;
    let errorSum = 0;
    let detailSum = 0;
    let bitSum = 0;
    let cells = 0;
    for (let cy = cy0; cy < cy1; cy++) {
      for (let cx = cx0; cx < cx1; cx++) {
        errorSum += error[cy * cellsX + cx];
        detailSum += detail[cy * cellsX + cx];
        bitSum += bits[cy * cellsX + cx];
        cells++;
      }
    }
    if (cells === 0) return { verdict: 'faithful', psnr: Infinity, detail: 0, bytes: 0 };
    const mse = errorSum / cells;
    const psnr = mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse);
    const verdict =
      psnr >= FAITHFUL_PSNR || fitted.saturated
        ? 'faithful'
        : fitted.weightEffect < 1 || fitted.yielded >= EXHAUSTED_SHARE
          ? 'no-room'
          : 'improvable';
    return { verdict, psnr, detail: Math.sqrt(detailSum / cells), bytes: bitSum / 8 };
  }

  private lastFit(): Fitted {
    if (!this.last) throw new Error('no result: encode() was not called, or was stopped');
    return this.last;
  }

  /** Share of the cells without focus whose luma block is at its floor. */
  private yielded(plan: JpegPlan): number {
    const floor = this.codec.floorCells(plan);
    // Flat cells (mosaic squares, solid covers, an empty sky) are at their floor at any rate:
    // they say nothing about what the rest could still give.
    const fixed = this.codec.fixedCells(plan);
    const { emphasis } = this.renderer;
    let untouched = 0;
    let atFloor = 0;
    for (let c = 0; c < floor.length; c++) {
      if (emphasis[c] > 0 || fixed[c]) continue;
      untouched++;
      atFloor += floor[c];
    }
    return untouched ? atFloor / untouched : 1;
  }

  private toSource(x0: number, y0: number, x1: number, y1: number): Rect {
    const sx = this.sourceWidth / this.width;
    const sy = this.sourceHeight / this.height;
    return {
      x0: x0 * sx,
      y0: y0 * sy,
      x1: Math.min(this.width, x1) * sx,
      y1: Math.min(this.height, y1) * sy,
    };
  }
}

/** What one fit left behind. */
type Fitted = {
  /** The share of the focus weight it was made with, as an exponent. */
  weightEffect: number;
  plan: JpegPlan;
  saturated: boolean;
  /** Estimated bits per cell. */
  cellBits: Float32Array;
  /** See EncodeResult.yielded. */
  yielded: number;
} & ({ ok: true; encoded: JpegEncoded } | { ok: false; minBytes: number });

/** A result and what it was made from. */
interface Outcome {
  fitted: Fitted;
  weights: Float32Array;
  result: EncodeResult;
  /** What the encoder had read when it made the file (JpegCodec.readChecksums()). */
  read: Int32Array;
}

/** A rate model and where the fit that made it ended. See Session.calibrate(). */
interface Calibration {
  model: RateModel;
  state: FitState;
}

const serials = new WeakMap<Region, number>();
let nextSerial = 1;

/**
 * The same text for the same region objects in the same order. Documents are not changed in place
 * (see checkDoc()), so documents with the same key render the same.
 */
function regionsKey(regions: readonly Region[]): string {
  return regions
    .map((region) => {
      let serial = serials.get(region);
      if (serial === undefined) {
        serial = nextSerial++;
        serials.set(region, serial);
      }
      return serial;
    })
    .join(',');
}

const docKey = (doc: EditDoc): string => regionsKey(doc.regions);

/** The same text for documents with the same covers in the same order: the same picture under
 *  them (see edit/render.ts). '' for none. */
const coverKey = (doc: EditDoc): string =>
  regionsKey(doc.regions.filter((region) => region.treatment.kind === 'cover'));

const isStrained = (codec: JpegCodec, plan: JpegPlan): boolean =>
  plan.setting === 0 && codec.thinningOf(plan) > STRAINED_THINNING;

/** Mistakes of the caller, not of the user: thrown rather than returned. */
function checkOptions(source: RgbaImage, options: SessionOptions): void {
  const { width, height } = source;
  const side = (v: number) => Number.isInteger(v) && v >= 1;
  if (!side(width) || !side(height) || source.data.length < width * height * 4)
    throw new RangeError(`openSession: no pixels in a ${width}x${height} source`);
  const { focusWeight, coarseWeight, slackBytes, documentSize } = options;
  if (documentSize && !(side(documentSize.width) && side(documentSize.height)))
    throw new RangeError('openSession: documentSize must be whole numbers from 1 up');
  for (const [name, weight] of Object.entries({ focusWeight, coarseWeight })) {
    if (weight !== undefined && !(Number.isFinite(weight) && weight >= 1))
      throw new RangeError(`openSession: ${name} must be a number from 1 up`);
  }
  if (slackBytes !== undefined && !(Number.isFinite(slackBytes) && slackBytes >= 0))
    throw new RangeError('openSession: slackBytes must be a number from 0 up');
}

/**
 * The size 'auto' tries first: the largest of sizeLadder() at 0.4 bits per pixel or more. Every
 * attempt is a full encode, and each says how far to move from there.
 */
export function firstSize(source: Size, budgetBytes: number): Size {
  const sizes = sizeLadder(source);
  return sizes[firstTry(sizes, budgetBytes)];
}

function firstTry(sizes: readonly Size[], budgetBytes: number): number {
  const index = sizes.findIndex((s) => s.width * s.height * 0.4 <= budgetBytes * 8);
  return index < 0 ? sizes.length - 1 : index;
}

/** The sizes 'auto' chooses from, largest first. */
export function sizeLadder(source: Size): Size[] {
  const sizes: Size[] = [];
  for (let i = 0; ; i++) {
    const factor = SIZE_STEP ** i;
    const size = {
      width: Math.max(1, Math.round(source.width * factor)),
      height: Math.max(1, Math.round(source.height * factor)),
    };
    // On the rounded size: 768 * (2^-0.25)^12 is 95.99999999999994.
    const longest = Math.max(size.width, size.height);
    if (i > 0 && longest < MIN_AUTO_SIDE) break;
    if (size.width * size.height <= MAX_OUTPUT_PIXELS && longest <= MAX_SIDE) sizes.push(size);
  }
  return sizes;
}

/**
 * Open a session for `source` (upright, opaque; see input/load.ts). The source is not modified and
 * must not change while the session is in use.
 */
export function openSession(source: RgbaImage, options: SessionOptions): OpenResult {
  return finish(openSessionSteps(source, options));
}

export type OpenResult =
  { ok: true; session: Session; first: EncodeResult & { ok: true } } | OpenFailure;

/** openSession() cut into steps (see steps.ts). */
export function* openSessionSteps(source: RgbaImage, options: SessionOptions): Steps<OpenResult> {
  const { budgetBytes } = options;
  if (!(Number.isFinite(budgetBytes) && budgetBytes > 0))
    return { ok: false, reason: 'invalid-budget' };
  checkOptions(source, options);
  const fixed = options.size !== undefined && options.size !== 'auto' ? options.size : null;
  if (fixed) {
    const valid = (v: number) => Number.isInteger(v) && v >= 1 && v <= MAX_SIDE;
    if (
      !valid(fixed.width) ||
      !valid(fixed.height) ||
      fixed.width * fixed.height > MAX_OUTPUT_PIXELS
    ) {
      return { ok: false, reason: 'invalid-size' };
    }
  }

  function* attempt(size: Size): Steps<Attempt> {
    let base = source;
    if (size.width !== source.width || size.height !== source.height) {
      base = resize(source, size.width, size.height);
      yield 'resize';
    }
    const frame = options.documentSize ?? source;
    const renderer = new RegionRenderer(base, frame.width, frame.height);
    const codec = new JpegCodec(renderer.pixels, codecOptionsOf(options));
    yield 'transform';
    const session = new Session(frame, { size, renderer, codec }, options);
    return { session, result: yield* session.encodeSteps(EMPTY_DOC) };
  }
  type Attempt = { session: Session; result: EncodeResult };
  const good = (a: Attempt): a is Attempt & { result: { ok: true } } =>
    a.result.ok && !a.result.strained;

  const sizes = fixed ? [fixed] : sizeLadder(source);
  const coarsest = (options.tuning?.scales ?? DEFAULT_TUNING.scales)[0];
  // Sizes are sorted largest first, and once one is good the smaller ones are too: find the first
  // good one, from firstSize() on.
  let firstGood = sizes.length; // smallest index known to be good
  let lastBad = -1; // largest index known not to be
  let best: Attempt | null = null;
  let smallest: Attempt | null = null; // the last size, if it was tried and is not good
  let index = firstTry(sizes, budgetBytes);
  while (lastBad + 1 < firstGood) {
    const tried = yield* attempt(sizes[index]);
    let next: number;
    if (good(tried)) {
      firstGood = index;
      best = tried;
      // Each step the table is finer than the coarsest leaves room for about one step up in size.
      const spare = Math.log(coarsest / tried.result.tableScale) / Math.log(SCALE_STEP);
      next = index - Math.max(1, Math.round(spare) - 1);
    } else {
      lastBad = index;
      if (index === sizes.length - 1) smallest = tried;
      // A file that cannot be made at all says by how much; one step down saves about a quarter.
      const shortfall = tried.result.ok ? 1 : tried.result.minBytes / budgetBytes;
      next = index + Math.max(1, Math.round(Math.log(shortfall) / Math.log(1.32)));
    }
    index = Math.min(firstGood - 1, Math.max(lastBad + 1, next));
  }
  const chosen = best ?? smallest;
  if (!chosen) throw new Error('no size was tried');
  if (!chosen.result.ok) {
    const { width, height } = chosen.session;
    return { ok: false, reason: 'below-minimum', minBytes: chosen.result.minBytes, width, height };
  }
  return { ok: true, session: chosen.session, first: chosen.result };
}
