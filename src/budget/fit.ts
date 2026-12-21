// Encode to a byte limit: never above it, and as close below it as the codec's steps allow.
//
// The codec's own size estimate picks the setting and steers the search; whether a file fits is
// only ever decided on the bytes of a real encode.

import { finish, type Steps } from '../steps.ts';
import type { BudgetCodec, Encoded, Plan } from './codec.ts';

/**
 * Where a fit starts and what it learnt: its setting and how real sizes compare with estimates.
 * A fit changes the state it is given; to make fits that do not depend on each other, give each a
 * copy of the same state.
 */
export interface FitState {
  /** Setting of the last result; -1 before the first. */
  setting: number;
  /** Real coded bits per estimated bit, as last observed. */
  ratio: number;
  /** Overhead bytes of the last encode; 0 before the first. */
  overheadBytes: number;
}

export const newFitState = (): FitState => ({ setting: -1, ratio: 1, overheadBytes: 0 });

export interface FitOptions {
  /** Unused bytes to settle for. Default: acceptedSlack(). */
  slackBytes?: number;
  /**
   * Whether the fit may refit the codec's rate model to this image (default true). A refit makes
   * the codec's earlier work stale; without it, a fit depends only on the codec's pixels and
   * weights, its rate model and the state it starts from.
   */
  adopt?: boolean;
}

export type FitResult<P extends Plan, E extends Encoded> =
  | {
      ok: true;
      encoded: E;
      plan: P;
      /**
       * More than the slack is left unused because more bytes would not make the file better: its
       * plan is saturated and no other setting does better within the limit.
       */
      saturated: boolean;
      /** Real encodes it took. */
      encodes: number;
    }
  | {
      ok: false;
      reason: 'invalid-budget';
    }
  | {
      ok: false;
      reason: 'below-minimum';
      /** Size of the smallest file the codec can produce. */
      minBytes: number;
      /** That smallest file's plan, for pointing at what costs most. */
      plan: P;
      encodes: number;
    };

/** Unused bytes a result may leave: 0.05% of the limit, or 24 bytes for small limits. */
export const acceptedSlack = (budgetBytes: number): number => Math.max(24, budgetBytes * 0.0005);

/** Real encodes a fit may take before it settles for the best file so far. */
const MAX_ENCODES = 12;
// The estimate is refitted once per fit when it is further than this from the real size.
const REFIT_BEYOND = 0.1;

/**
 * The setting whose plan for `targetBits` has the least distortion, searched from `start`, and
 * that plan. Settings are compared on sketches where the codec offers them.
 *
 * Over settings that use up the bits, distortion is unimodal in practice (too coarse: detail is
 * missing; too fine: every surviving coefficient costs extra bits), so a hill-climb finds it.
 * Over saturated settings, which leave bits unused, it is not: on line art or a two-tone picture a
 * coarse table can divide the coefficients evenly and beat the next finer one. The climb towards
 * finer settings therefore does not stop at a saturated plan.
 */
function* searchSetting<P extends Plan>(
  codec: BudgetCodec<P>,
  start: number,
  targetBits: number,
): Steps<P> {
  function* look(setting: number): Steps<Plan> {
    if (!codec.sketch) {
      const plan = codec.plan(setting, targetBits);
      yield 'plan';
      return plan;
    }
    const sketch = codec.sketch(setting, targetBits);
    yield 'sketch';
    return sketch;
  }
  const score = (plan: Plan) => (plan.starved ? Infinity : plan.distortion);
  let best = yield* look(start);
  // A starved plan says nothing about quality: first get down to where the bits suffice.
  while (best.starved && best.setting > 0) best = yield* look(best.setting - 1);
  const from = best;
  for (let next = from.setting + 1; next < codec.settingCount; next++) {
    const candidate = yield* look(next);
    if (score(candidate) < score(best)) best = candidate;
    else if (!candidate.saturated) break;
  }
  if (best === from) {
    for (let next = from.setting - 1; next >= 0; next--) {
      const candidate = yield* look(next);
      if (!(score(candidate) < score(best))) break;
      best = candidate;
    }
  }
  if (!codec.sketch) return best as P;
  const plan = codec.plan(best.setting, targetBits);
  yield 'plan';
  return plan;
}

/** Real encodes finerThatFits() may spend. */
const FINER_TRIES = 3;

/**
 * A fit ended on a saturated plan with bytes to spare. The search ran on estimates and aimed half
 * the slack below the limit, so a finer setting at or near its best may still fit and look better:
 * real encodes decide. Returns the better file, or `best` itself.
 */
function* finerThatFits<P extends Plan, E extends Encoded>(
  codec: BudgetCodec<P, E>,
  best: { encoded: E; plan: P },
  budgetBytes: number,
  aimBytes: number,
  state: FitState,
  tooFine: number,
): Steps<{ best: { encoded: E; plan: P }; encodes: number }> {
  let encodes = 0;
  for (let s = best.plan.setting + 1; s < tooFine && encodes < FINER_TRIES; s++) {
    const top = codec.plan(s, Infinity);
    yield 'plan';
    // Finer settings cost more: once one is clearly over the limit, so are the rest.
    if (state.overheadBytes + (top.bits * state.ratio) / 8 > budgetBytes * (1 + REFIT_BEYOND))
      break;
    if (!(top.distortion < best.plan.distortion)) continue;
    let plan = top;
    let encoded = codec.encode(plan);
    encodes++;
    yield 'encode';
    if (encoded.bytes.length > budgetBytes) {
      // Just over: a plan a little below its best may fit and still be better.
      const coded = encoded.bytes.length - encoded.overheadBytes;
      plan = codec.plan(s, (top.bits * (aimBytes - encoded.overheadBytes)) / coded);
      yield 'plan';
      if (!(plan.distortion < best.plan.distortion) || encodes >= FINER_TRIES) break;
      encoded = codec.encode(plan);
      encodes++;
      yield 'encode';
      if (encoded.bytes.length > budgetBytes) break;
    }
    best = { encoded, plan };
    if (!plan.saturated) break;
  }
  return { best, encodes };
}

export function fitToBudget<P extends Plan, E extends Encoded>(
  codec: BudgetCodec<P, E>,
  budgetBytes: number,
  state: FitState,
  options: FitOptions = {},
): FitResult<P, E> {
  return finish(fitSteps(codec, budgetBytes, state, options));
}

/** fitToBudget() cut into steps (see steps.ts). */
export function* fitSteps<P extends Plan, E extends Encoded>(
  codec: BudgetCodec<P, E>,
  budgetBytes: number,
  state: FitState,
  options: FitOptions = {},
): Steps<FitResult<P, E>> {
  if (!(Number.isFinite(budgetBytes) && budgetBytes > 0)) {
    return { ok: false, reason: 'invalid-budget' };
  }
  const slack = options.slackBytes ?? acceptedSlack(budgetBytes);
  const adopt = options.adopt ?? true;
  const aimBytes = budgetBytes - slack / 2;
  const targetBits = () => Math.max(0, ((aimBytes - state.overheadBytes) * 8) / state.ratio);
  const clampSetting = (s: number) => Math.min(codec.settingCount - 1, Math.max(0, s));
  const choose = () => searchSetting(codec, clampSetting(state.setting), targetBits());
  let encodes = 0;

  if (!codec.calibrated) {
    if (!adopt) throw new Error('fitToBudget: an uncalibrated codec needs adopt');
    // The generic rate model is far off at low rates. One encode at a guessed setting teaches the
    // codec this image's statistics; the search starts after that.
    if (state.setting < 0) state.setting = codec.guessSetting(budgetBytes);
    const guess = codec.plan(clampSetting(state.setting), targetBits());
    yield 'plan';
    const first = codec.encode(guess);
    encodes++;
    yield 'encode';
    codec.adopt(first);
    state.overheadBytes = first.overheadBytes;
    state.ratio = 1;
  } else if (state.setting < 0) {
    state.setting = codec.guessSetting(budgetBytes);
  }

  let plan = yield* choose();
  let best: { encoded: E; plan: P } | null = null;
  let refitted = false;
  let saturated = false;
  // Settings from here on cannot fit at all: their smallest file is over the limit.
  let tooFine = codec.settingCount;
  // Estimated bits of the largest plan seen to fit and of the smallest seen not to.
  let fitsAt = -Infinity;
  let failsAt = Infinity;

  while (encodes < MAX_ENCODES) {
    const encoded = codec.encode(plan);
    encodes++;
    yield 'encode';
    const size = encoded.bytes.length;
    const codedBits = (size - encoded.overheadBytes) * 8;
    const ratio = plan.bits > 0 && codedBits > 0 ? codedBits / plan.bits : 1;
    state.overheadBytes = encoded.overheadBytes;
    state.setting = plan.setting;
    if (size <= budgetBytes && (!best || size > best.encoded.bytes.length))
      best = { encoded, plan };

    // How far off the estimate is: from the real size (a refit makes them agree), or from the
    // correction the plan was made with.
    const off = adopt ? ratio : ratio / state.ratio;
    if (!refitted && Math.abs(off - 1) > REFIT_BEYOND) {
      // Refit the rate model, or at least correct for it, and choose the setting again.
      refitted = true;
      if (adopt) codec.adopt(encoded);
      state.ratio = adopt ? 1 : ratio;
      fitsAt = -Infinity;
      failsAt = Infinity;
      plan = yield* choose();
      continue;
    }
    state.ratio = ratio;

    if (size <= budgetBytes) {
      if (budgetBytes - size <= slack) break;
      if (plan.saturated) {
        // More bytes cannot help under this setting, but another may use them: the target has
        // moved since the setting was chosen. Search again; if nothing else is better, this is
        // as good as the codec gets within the limit.
        const other = yield* searchSetting(codec, plan.setting, targetBits());
        if (other.setting === plan.setting || other.setting >= tooFine) {
          // The best file may be an earlier encode of this same setting: the same file.
          saturated = best?.plan.setting === plan.setting && best.plan.saturated;
          break;
        }
        fitsAt = -Infinity;
        failsAt = Infinity;
        plan = other;
        continue;
      }
      fitsAt = Math.max(fitsAt, plan.bits);
    } else {
      failsAt = Math.min(failsAt, plan.bits);
      if (plan.starved) {
        // Nothing smaller under this setting. A coarser one is the only way down.
        tooFine = Math.min(tooFine, plan.setting);
        if (plan.setting === 0) break;
        fitsAt = -Infinity;
        failsAt = Infinity;
        plan = codec.plan(plan.setting - 1, targetBits());
        yield 'plan';
        continue;
      }
    }

    // Next target: what the observed ratio suggests, kept strictly inside the known bracket.
    let target = targetBits();
    if (!(target > fitsAt && target < failsAt)) {
      if (failsAt === Infinity) target = fitsAt * (1 + slack / budgetBytes);
      else if (fitsAt === -Infinity) target = failsAt * (1 - slack / budgetBytes);
      else target = (fitsAt + failsAt) / 2;
    }
    const next = codec.plan(plan.setting, target);
    yield 'plan';
    // The codec has no plan between the two ends of the bracket: the best so far stands.
    if (next.bits <= fitsAt || next.bits >= failsAt) break;
    plan = next;
  }

  if (best && saturated) {
    const finer = yield* finerThatFits(codec, best, budgetBytes, aimBytes, state, tooFine);
    encodes += finer.encodes;
    best = finer.best;
    state.setting = best.plan.setting;
    state.overheadBytes = best.encoded.overheadBytes;
  }
  if (best) {
    // Unused bytes within the slack need no excuse.
    saturated &&= best.plan.saturated && budgetBytes - best.encoded.bytes.length > slack;
    return { ok: true, ...best, saturated, encodes };
  }

  // Nothing fitted. The smallest file there is decides between "fits after all" and "cannot fit".
  const floorPlan = codec.plan(0, 0);
  yield 'plan';
  const floor = codec.encode(floorPlan);
  encodes++;
  yield 'encode';
  state.overheadBytes = floor.overheadBytes;
  state.setting = floorPlan.setting;
  if (floor.bytes.length <= budgetBytes)
    return { ok: true, encoded: floor, plan: floorPlan, saturated: false, encodes };
  return {
    ok: false,
    reason: 'below-minimum',
    minBytes: floor.bytes.length,
    plan: floorPlan,
    encodes,
  };
}
