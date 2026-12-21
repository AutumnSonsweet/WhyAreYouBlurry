// The page at http://…/: puts its parts together and starts it. See page.ts for how they relate.

import './commands.ts';
import './ribbon.ts';
import type { EditDoc } from '../edit/document.ts';
import { subject } from './commands.ts';
import { renderZoom } from './draw.ts';
import { drawAnew, paint, persist } from './edits.ts';
import { hoverMarks } from './marks.ts';
import { openFirst } from './opening.ts';
import { engine, page, stage } from './page.ts';
import { padEvenly } from './panel.ts';
import { hoverRate } from './rate.ts';
import { isShown, shownLog } from './results.ts';
import { flush } from './store.ts';
import { setViewing } from './view.ts';

stage.host = {
  // Over the original or plain compression, marks would leave no trace.
  drawing: () => setViewing('result'),
  commit: (shape) => {
    setViewing('result');
    return paint(shape);
  },
  viewChanged: renderZoom,
  hover: (point) => {
    hoverMarks(point);
    hoverRate(point);
  },
};

padEvenly();

window.addEventListener('pagehide', () => void flush());
document.addEventListener('visibilitychange', () => {
  // What is kept is one picture, whatever the number of tabs: that of the tab looked at last.
  if (document.visibilityState === 'hidden') void flush();
  else persist();
});

// For the tests and the measurements in tests/e2e: read-only views of the state.
const hook = {
  get doc(): EditDoc {
    return page.picture?.log.doc ?? { regions: [] };
  },
  get result() {
    const result = page.picture?.done?.result;
    return result
      ? { bytes: result.bytes.length, width: result.width, height: result.height }
      : null;
  },
  /** The engine has answered for what is marked now, and its answer is on the canvas. */
  get done() {
    const { status } = engine;
    if (status.at === 'failed') return status.want.doc === page.picture?.log.doc;
    return (
      status.at === 'done' && status.want.doc === page.picture?.log.doc && isShown(status.result)
    );
  },
  /** Writes what the page keeps at once, as it does a moment after each change. */
  saved: flush,
  get budget() {
    return page.budget;
  },
  get picture() {
    const { picture } = page;
    return picture ? { name: picture.name, width: picture.width, height: picture.height } : null;
  },
  get subject() {
    return subject.last;
  },
  shownLog,
  get view() {
    return { scale: stage.scale, ox: stage.ox, oy: stage.oy };
  },
};
declare global {
  interface Window {
    wayb: typeof hook;
  }
}
window.wayb = hook;

drawAnew();
void openFirst();
