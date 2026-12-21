// A long call comes in two forms: one that runs to the end, and one cut into steps, a generator
// that yields after each step and returns the result. A caller in a Worker drives the second, so
// that between steps it can answer messages, report progress and stop (by calling return() on
// the generator). Both forms run the same code and give the same result.
// Any yield may be the last: what a generator has changed by then must be left so that the next
// call can go on from it.

/** What the step just done was. */
export type Step =
  /** The source scaled to the output size. */
  | 'resize'
  /** Pixels taken to DCT coefficients. */
  | 'transform'
  /** The document applied to the pixels. */
  | 'render'
  /** A rough plan for one quantisation setting, from a sample of the blocks. */
  | 'sketch'
  /** A plan: the level of every block. */
  | 'plan'
  /** A real encode. */
  | 'encode'
  /** A plan decoded to check how blocky it looks. */
  | 'check';

export type Steps<T> = Generator<Step, T, void>;

/** Runs `steps` to the end and returns the result. */
export function finish<T>(steps: Steps<T>): T {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}
