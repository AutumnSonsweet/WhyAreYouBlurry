// The marks over the picture. Outlines show all the time. Colours would be in the way of judging
// the picture, so they show when there is something to tell and then fade: for what was just
// marked, for the region the pointer comes to, and, as long as it is picked, for the region
// picked in the table. A subject just found shows by everything else going dark for a moment.

import type { Labels } from '../app/labels.ts';
import { traceOutlines } from '../app/outline.ts';
import { lookOf, rowKey } from '../app/roles.ts';
import type { Region } from '../edit/document.ts';
import { $ } from './dom.ts';
import { pixel, TintRaster } from './overlay.ts';
import { page, stage } from './page.ts';
import { settings } from './settings.ts';
import type { Hover } from './stage.ts';

/** What the colours show: every region, one row of the table (by key), or all but focus, darkened. */
export type Showing = { kind: 'all' } | { kind: 'region'; key: string } | { kind: 'spotlight' };

/** Milliseconds at full strength, before the fade. */
const HOLD = { all: 900, region: 900, hover: 1500, spotlight: 1100 };
/** As long as the transition of #tint in style.css, and a little more. */
const FADE = 650;

const TINT = 0.35;
const PICKED = 0.5;
const VEIL = 0.5;
const DARK = 0.62;

const raster = new TintRaster();
let showing: Showing | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let frame = 0;
let hovered: string | null = null;
/**
 * How the row picked in the table shows: in colour from when it is picked until it is changed, then
 * its colours go, so that what the change did can be seen.
 */
let pickedTint: 'on' | 'going' | 'off' = 'on';
let outlines: { labels: Labels; version: number; path: Path2D } | null = null;

/** The row of the table a region is in; '' for none. */
const rowOfRegion = (region: Region | null): string => (region ? rowKey(region.treatment) : '');

/** The colour of each owner in `labels`; a row picked is the key of its row. */
function colorsOf(labels: Labels, what: Showing | { kind: 'picked'; key: string }): number[] {
  const { regions } = labels;
  switch (what.kind) {
    case 'all':
      return [0, ...regions.map((r) => pixel(lookOf(r).color, TINT))];
    case 'region':
      return [
        0,
        ...regions.map((r) => (rowOfRegion(r) === what.key ? pixel(lookOf(r).color, TINT) : 0)),
      ];
    case 'spotlight':
      return [null, ...regions].map((r) =>
        r?.treatment.kind === 'focus' ? 0 : pixel('#000000', DARK),
      );
    case 'picked':
      return [null, ...regions].map((r) => {
        if (rowOfRegion(r) !== what.key) return pixel('#ffffff', VEIL);
        return r ? pixel(lookOf(r).color, PICKED) : pixel('#8a8a8a', PICKED);
      });
  }
}

function outlinesOf(labels: Labels): Path2D {
  if (outlines?.labels !== labels || outlines.version !== labels.version) {
    const path = new Path2D();
    traceOutlines(labels.owner, labels.width, labels.height, path);
    outlines = { labels, version: labels.version, path };
  }
  return outlines.path;
}

/** Brings the outlines and colours to the marks, the view and what is picked. */
export function renderMarks(): void {
  const { picture } = page;
  const labels = picture?.labels;
  const shown = settings.regions && picture?.viewing === 'result';
  const highlight = picture?.highlight ?? null;
  const region = labels?.regions.find((r) => r.id === highlight);
  const picked = highlight === '' ? '' : region ? rowKey(region.treatment) : null;
  const tinted = picked !== null && pickedTint !== 'off';
  const what = tinted ? { kind: 'picked' as const, key: picked } : shown ? showing : null;
  if (tinted && pickedTint === 'on') fadeIn();
  stage.setLayers({
    outlines:
      labels && shown
        ? { path: outlinesOf(labels), width: labels.width, height: labels.height }
        : null,
    tint: labels && what ? raster.draw(labels, colorsOf(labels, what)) : null,
  });
}

function fadeIn(): void {
  cancel();
  $('tint').classList.add('on');
}

/** Stops what was to come of the colours. */
function cancel(): void {
  clearTimeout(timer);
  cancelAnimationFrame(frame);
}

/**
 * Lets the colours go after `hold` ms, counted from the first frame that shows them: a page busy
 * with a large picture paints late, and they would otherwise go before they were seen.
 */
function fadeOut(hold: number): void {
  cancel();
  // The first frame after now shows the colours; the hold starts once it is painted.
  frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => {
      timer = setTimeout(() => {
        $('tint').classList.remove('on');
        timer = setTimeout(() => {
          showing = null;
          renderMarks();
        }, FADE);
      }, hold);
    });
  });
}

/** Shows colours for a moment. A region picked in the table goes before. */
export function flash(what: Showing, hold = HOLD[what.kind]): void {
  showing = what;
  if (page.picture && page.picture.highlight !== null && pickedTint !== 'off') return;
  fadeIn();
  renderMarks();
  fadeOut(hold);
}

/** Nothing of the picture before stays. */
export function forgetMarks(): void {
  cancel();
  showing = null;
  hovered = null;
  pickedTint = 'on';
  $('tint').classList.remove('on');
}

/** Picks a row of the table, by one of its regions, or lets it go: '' for what no region marks,
 *  null for none. */
export function pick(id: string | null): void {
  const { picture } = page;
  if (!picture) return;
  picture.highlight = id;
  pickedTint = 'on';
  renderMarks();
  if (id === null) fadeOut(0);
}

/** The row picked was changed: its colours go, and it stays picked. */
export function untintPicked(): void {
  if (pickedTint !== 'on' || page.picture?.highlight == null) return;
  pickedTint = 'going';
  cancel();
  $('tint').classList.remove('on');
  timer = setTimeout(() => {
    pickedTint = 'off';
    renderMarks();
  }, FADE);
}

/** The pointer is over this point of the picture, or over none. */
export function hoverMarks(point: Hover | null): void {
  const { picture } = page;
  let id: string | null = null;
  if (picture && point && settings.regions && !settings.rate && picture.viewing === 'result') {
    const { labels } = picture;
    const x = Math.floor((point.source.x * labels.width) / picture.width);
    const y = Math.floor((point.source.y * labels.height) / picture.height);
    const region = labels.regions[labels.regionAt(x, y)];
    id = region ? rowKey(region.treatment) : null;
  }
  if (id === hovered || showing?.kind === 'spotlight') return;
  hovered = id;
  if (id !== null) flash({ kind: 'region', key: id }, HOLD.hover);
}
