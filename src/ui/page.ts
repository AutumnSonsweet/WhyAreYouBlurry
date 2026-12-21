// What the parts of the page share: the picture that is open, the limit, and the few things
// there is one of. The parts build on each other in this order, each using only those before it:
// settings, picture, page; marks, rate; draw-tools, draw; edits; view; results; opening; drops,
// clipboard, dialogs; ribbon, commands; main.

import { $ } from './dom.ts';
import { Engine } from './engine.ts';
import { PhoneLayout } from './phone.ts';
import type { OpenPicture } from './picture.ts';
import { Stage } from './stage.ts';

export const DEFAULT_BUDGET = 100_000;

export const page = {
  picture: null as OpenPicture | null,
  /** The limit, in bytes. Stays for the next picture. */
  budget: DEFAULT_BUDGET,
  /** A file is being fetched or decoded. */
  opening: false,
};

export const engine = new Engine();

export const stage = new Stage($('stage'));

/** Below 1000 px wide; the picture then fills the canvas but for 8 px, as in the design. */
export const phone = new PhoneLayout(
  (on) => stage.setMargin(on ? 8 : 24),
  () => stage.pressCloses(),
);

/** Whether the numbers shown are of an older state than the marks, the limit and the size. */
export function isStale(): boolean {
  if (!page.picture?.last) return false;
  return page.opening || !(engine.status.at === 'done' || engine.status.at === 'failed');
}
