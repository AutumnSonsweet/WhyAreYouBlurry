// What hitting a byte limit needs from an image format. Nothing here knows about JPEG: a format
// joins by describing its choices as "settings" (coarse global switches, such as a quantisation
// table) and "plans" (how the units of the image share a number of bits under one setting).

/** How the image's units share the bits under one setting. */
export interface Plan {
  readonly setting: number;
  /** Estimated size of the coded data, in bits. */
  readonly bits: number;
  /** Weighted distortion, comparable between settings of the same codec. */
  readonly distortion: number;
  /**
   * Every unit is at its best encoding for this setting: more bits cannot be spent under it. Says
   * nothing about other settings; see FitResult.saturated for "as good as it gets".
   */
  readonly saturated: boolean;
  /** Every unit is at its floor for this setting: fewer bits cannot be spent. */
  readonly starved: boolean;
}

export interface Encoded {
  readonly bytes: Uint8Array;
  /** Bytes of the file that no plan changes: headers and tables. */
  readonly overheadBytes: number;
}

export interface BudgetCodec<P extends Plan = Plan, E extends Encoded = Encoded> {
  /** Settings are numbered 0 (coarsest, smallest files) to settingCount - 1 (finest). */
  readonly settingCount: number;
  /** False until adopt() has fitted the rate model to this image. */
  readonly calibrated: boolean;
  /** A reasonable setting to start from for this many bytes. */
  guessSetting(budgetBytes: number): number;
  /**
   * The plan under `setting` with the least weighted distortion among those estimated at no more
   * than `targetBits`; the cheapest plan, flagged `starved`, when none is that small.
   */
  plan(setting: number, targetBits: number): P;
  /**
   * Optional: an estimate of plan()'s bits, distortion and flags, cheaper to make, for comparing
   * settings. It cannot be encoded.
   */
  sketch?(setting: number, targetBits: number): Plan;
  encode(plan: P): E;
  /** Refit the rate model to what `encoded` actually cost. Earlier plans become stale. */
  adopt(encoded: E): void;
}
