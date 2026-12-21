// The marks: strokes, undo, "其余设为背景", the rows of the region table. Every change asks for a
// result and is saved.

import {
  clearEdits,
  paintEdits,
  type Rgb,
  removeEdits,
  restEdit,
  rowKey,
  rowOf,
  swapEdits,
  treatEdits,
  treatmentOfRow,
} from '../app/roles.ts';
import type { BackgroundMethod, Edit, Treatment } from '../edit/document.ts';
import type { Shape } from '../edit/shape.ts';
import { clearSizeError, renderAll, renderSizeField, renderTarget } from './draw.ts';
import { flash, forgetMarks, type Showing, untintPicked } from './marks.ts';
import { engine, page, stage } from './page.ts';
import { backgroundRole, followRow, roleNow, settings, strengthNow } from './settings.ts';
import { save } from './store.ts';
import { toast } from './toast.ts';

/** What to show in colour once the change is drawn. */
let news: Showing | null = null;

/** One undoable action, and what it shows in colour; whether it changed anything. */
export function act(edits: Edit[], showing: Showing | null = null): boolean {
  if (!page.picture?.log.push(edits)) return false;
  news = showing;
  refresh();
  return true;
}

/** Paints a shape with the tool in use. */
export function paint(shape: Shape): boolean {
  const { picture } = page;
  if (!picture) return false;
  const role = roleNow();
  if (!role) return act([{ type: 'erase', shape }]);
  const edits = paintEdits(picture.log.doc, role, shape, strengthNow());
  return act(edits, { kind: 'region', key: rowKey(role) });
}

export function undo(): void {
  if (!page.picture?.log.undo()) return;
  news = { kind: 'all' };
  refresh();
}

export function redo(): void {
  if (!page.picture?.log.redo()) return;
  news = { kind: 'all' };
  refresh();
}

/** What no region marks becomes what 背景 paints now. */
export function markRest(): void {
  const { picture, budget } = page;
  if (!picture) return;
  picture.updateLabels(budget);
  const role = backgroundRole();
  const edit = restEdit(picture.log.doc, picture.labels, role, strengthNow());
  if (edit) act([edit], { kind: 'region', key: rowKey(role) });
  else toast('没有未标记的地方');
}

export function swap(): void {
  const { picture, budget } = page;
  if (!picture) return;
  picture.updateLabels(budget);
  const { method, strengths } = settings;
  const next = method === 'cover' ? 'blur' : method;
  const edits = swapEdits(picture.log.doc, picture.labels, next, strengths);
  if (edits) act(edits, { kind: 'all' });
}

/** The row picked in the table; null for none, and for the unmarked part. */
export function pickedRow(): string | null {
  const { picture } = page;
  return picture ? rowOf(picture.log.doc, picture.highlight) : null;
}

/** Whether the row picked in the table can be deleted. */
export function canDelete(): boolean {
  const { picture } = page;
  return picture !== null && removeEdits(picture.log.doc, pickedRow()).length > 0;
}

export function deletePicked(): void {
  const { picture } = page;
  if (picture) act(removeEdits(picture.log.doc, pickedRow()));
}

/**
 * Gives a row of the table another treatment. 背景 paints into the same row after as before:
 * if it painted into this one, it takes the method or colour too.
 */
function treatRow(key: string, to: Treatment): void {
  const { picture } = page;
  if (!picture) return;
  const edits = treatEdits(picture.log.doc, key, to);
  const first = edits[0];
  if (first?.type !== 'set-treatment') return;
  followRow(key, first.treatment);
  // Colours would be in the way of seeing what changed.
  untintPicked();
  act(edits);
}

/** What can change in a row of the table: of background, the method or strength; of a cover, the
 *  fill and its colour. */
export type RowChange =
  | { readonly method: BackgroundMethod }
  | { readonly strength: number }
  | { readonly fill: 'solid'; readonly color: Rgb }
  | { readonly fill: 'inpaint' };

/** Changes what the row picked in the table does. */
export function treatPicked(change: RowChange): void {
  const key = pickedRow();
  const t = page.picture && key !== null ? treatmentOfRow(page.picture.log.doc, key) : null;
  if (!t || key === null) return;
  if ('fill' in change) {
    if (t.kind !== 'cover') return;
    treatRow(
      key,
      change.fill === 'solid'
        ? { kind: 'cover', fill: 'solid', color: change.color }
        : { kind: 'cover', fill: 'inpaint' },
    );
  } else if (t.kind === 'background') treatRow(key, { ...t, ...change });
}

/** The strength of a background method: of its row, if there is one, and of rows to come. */
export function setStrength(value: number): void {
  const { method, strengths } = settings;
  if (method === 'cover') return;
  settings.strengths = { ...strengths, [method]: value };
  persist();
  const key = rowKey({ kind: 'background', method });
  const treatment = page.picture && treatmentOfRow(page.picture.log.doc, key);
  if (treatment?.kind === 'background') treatRow(key, { ...treatment, strength: value });
}

export function clearAll(): void {
  if (page.picture) act(clearEdits(page.picture.log.doc));
}

export function setBudget(bytes: number): void {
  if (bytes === page.budget) return;
  page.budget = bytes;
  exportedLine('');
  refresh();
}

export function setSize(size: 'auto' | { width: number; height: number }): void {
  if (!page.picture) return;
  page.picture.size = size;
  exportedLine('');
  renderSizeField();
  refresh();
}

/** The line in the panel about the file exported last; '' for none. */
export function exportedLine(text: string): void {
  const line = document.getElementById('exported') as HTMLElement;
  line.textContent = text;
  line.hidden = text === '';
}

/** A change is still to be drawn. */
let due = false;

/**
 * Asks for a result for the current state at once; what depends on the marks follows in tasks of
 * their own (the labels, then the drawing), so that letting go of a stroke on a large picture is a
 * few short tasks, not one long one.
 */
export function refresh(): void {
  const { picture, budget } = page;
  if (!picture) return;
  engine.update({ doc: picture.log.doc, budget, size: picture.size });
  persist();
  if (!due) setTimeout(redraw, 0);
  due = true;
}

function redraw(): void {
  due = false;
  page.picture?.updateLabels(page.budget);
  setTimeout(() => {
    // Another change has come and will be drawn with this one.
    if (due) return;
    if (news) flash(news);
    news = null;
    renderAll();
    // The marks show the last stroke now.
    stage.releaseInk();
  }, 0);
}

/** Draws a picture just opened, or none, at once. */
export function drawAnew(): void {
  const { picture } = page;
  forgetMarks();
  news = null;
  clearSizeError();
  stage.setSource(picture?.width ?? 0, picture?.height ?? 0);
  picture?.updateLabels(page.budget);
  renderTarget();
  renderSizeField();
  renderAll();
  stage.releaseInk();
}

/** Saves what a reload brings back. */
export function persist(): void {
  const { picture, budget } = page;
  if (!picture) return;
  const { file, name, size, log } = picture;
  save({
    file,
    name,
    budget,
    size: typeof size === 'object' ? `${size.width}x${size.height}` : 'auto',
    log: log.toJSON(),
    settings: { ...settings },
  });
}
