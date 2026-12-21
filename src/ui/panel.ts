// The panel beside the canvas: the size against the limit, where the bytes went (meter and
// region table), and how the marked file compares with plain compression at the same size. The
// row picked in the table shows what it can be changed to, under it.

import { amount, decibels, limitAmount, share, unitFor } from '../app/format.ts';
import type { Labels } from '../app/labels.ts';
import { COLORS, type Look, lookOf, METHOD_NAMES, REST_LOOK, rowKey } from '../app/roles.ts';
import type { Treatment } from '../edit/document.ts';
import type { RegionRow } from '../session.ts';
import { $, all, isHeld } from './dom.ts';
import type { Done } from './engine.ts';
import { settings } from './settings.ts';

export type Taken = Omit<RegionRow, 'id'>;

export interface Row {
  /** Which row it is (roles.ts, rowKey()); '' for the unmarked part. */
  key: string;
  /** The id of its first region, which stands for it when it is picked; '' for the unmarked part. */
  anchor: string;
  look: Look;
  /** What its regions do; null for the unmarked part. */
  treatment: Treatment | null;
  /** Of the whole picture, 0 to 1. */
  area: number;
  /** What it takes in the last result; null if it was not all there yet. */
  taken: Taken | null;
}

/** The numbers of several regions as those of one: squared errors add up over the pixels. */
function join(parts: readonly Taken[]): Taken {
  if (parts.length === 1) return parts[0];
  const pixels = parts.reduce((s, t) => s + t.pixels, 0);
  const bytes = parts.reduce((s, t) => s + t.bytes, 0);
  const psnr = (of: (t: Taken) => number) => {
    if (pixels === 0) return Number.NaN;
    const error = parts.reduce((s, t) => (t.pixels ? s + t.pixels * 10 ** (-of(t) / 10) : s), 0);
    return error === 0 ? Infinity : -10 * Math.log10(error / pixels);
  };
  return {
    pixels,
    bytes,
    bitsPerPixel: pixels ? (bytes * 8) / pixels : 0,
    psnr: psnr((t) => t.psnr),
    uneditedPsnr: psnr((t) => t.uneditedPsnr),
  };
}

/**
 * Rows of the table, in the order of the design: focus, background methods, covers, the rest; one
 * per kind of marking, however many regions it has. The regions and their areas are those of
 * `labels`, which follow the marks at once; the numbers come from the last result. While that is
 * `stale`, the areas are the labels' too.
 */
export function rowsOf(labels: Labels, done: Done | null, stale: boolean): Row[] {
  const table = done?.detail?.table;
  const byId = new Map(table?.rows.map(({ id, ...taken }) => [id ?? '', taken]));
  const pixels = done ? done.result.width * done.result.height : 1;
  const counts = labels.counts();
  const rows = new Map<string, Row & { parts: (Taken | undefined)[] }>();
  [null, ...labels.regions].forEach((region, i) => {
    const id = region?.id ?? '';
    const key = region ? rowKey(region.treatment) : '';
    const taken = byId.get(id);
    let row = rows.get(key);
    if (!row) {
      const look = region ? lookOf(region) : REST_LOOK;
      const treatment = region?.treatment ?? null;
      row = { key, anchor: id, look, treatment, area: 0, taken: null, parts: [] };
      rows.set(key, row);
    }
    row.area += table && !stale ? (taken?.pixels ?? 0) / pixels : counts[i] / labels.owner.length;
    row.parts.push(taken);
  });
  return [...rows.values()]
    .filter((r) => r.area > 0)
    .map(({ parts, ...row }) => ({
      ...row,
      taken: parts.every((t) => t !== undefined) ? join(parts as Taken[]) : null,
    }))
    .sort((a, b) => a.look.rank - b.look.rank);
}

export interface PanelState {
  budget: number;
  bytes: number | null;
  /** The last answer is that it does not fit. */
  failed: boolean;
  /** The numbers are for an older state; new ones are being computed. */
  stale: boolean;
  rows: Row[];
  headerBytes: number;
  /** The key of the row picked; '' for the unmarked part, null for none. */
  picked: string | null;
}

/** Where the size against the limit shows: the panel, and the top bar below 1000 px. */
const SIZE_VIEWS = [
  { now: 'now', limit: 'limit', unit: 'limit-unit', left: 'left', meter: 'meter' },
  { now: 'm-now', limit: 'm-limit', unit: 'm-unit', left: 'm-left', meter: 'm-meter' },
];

/** Fades the numbers while new ones are being computed. */
export function setStale(stale: boolean): void {
  for (const id of ['side', 'mbar']) $(id).classList.toggle('stale', stale);
}

export function renderSize(state: PanelState): void {
  const { budget, bytes } = state;
  const unit = unitFor(budget);
  let left = '';
  let over = false;
  if (state.failed) {
    left = '装不下';
    over = true;
  } else if (bytes !== null && bytes > budget) {
    left = `超出 ${amount(bytes - budget, budget)} ${unit.name}`;
    over = true;
  } else if (bytes !== null) {
    const rest = budget - bytes;
    // Under a tenth of the unit, in bytes: "剩余 0.0 KB" would read as nothing left.
    left =
      rest < unit.bytes / 10 ? `剩余 ${rest} 字节` : `剩余 ${amount(rest, budget)} ${unit.name}`;
  }
  const parts: { color: string; bytes: number; label: string }[] = state.rows.map((r) => ({
    color: r.look.color,
    bytes: r.taken?.bytes ?? 0,
    label: r.look.name + (r.look.tag ? ` ${r.look.tag}` : ''),
  }));
  parts.push({ color: COLORS.header, bytes: state.headerBytes, label: '文件头' });
  for (const ids of SIZE_VIEWS) {
    $(ids.limit).textContent = limitAmount(budget);
    $(ids.unit).textContent = unit.name;
    $(ids.now).textContent = bytes === null ? '—' : amount(bytes, budget);
    const leftEl = $(ids.left);
    leftEl.textContent = left;
    if (left) leftEl.className = over ? 'left over' : 'left';
    const meter = $(ids.meter);
    meter.replaceChildren();
    if (bytes === null) continue;
    for (const part of parts) {
      if (part.bytes <= 0) continue;
      const i = document.createElement('i');
      i.style.width = `${Math.min(100, (part.bytes / budget) * 100).toFixed(2)}%`;
      i.style.background = part.color;
      i.setAttribute('aria-label', `${part.label} ${amount(part.bytes, budget)}`);
      meter.append(i);
    }
  }
  setStale(state.stale);
}

/** What the table shows now: drawn again only when it changes, so a click is not lost. */
let shownTable = '';
/** The lines of the rows, by anchor; they stay as long as their row, and so does what is in them. */
const lines = new Map<string, HTMLElement>();
let onSelect: (anchor: string) => void = () => {};

function lineOf(anchor: string): HTMLElement {
  let line = lines.get(anchor);
  if (!line) {
    line = document.createElement('div');
    line.className = 'rw';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'rr';
    button.addEventListener('click', () => onSelect(anchor));
    line.append(button);
    lines.set(anchor, line);
  }
  return line;
}

function fillLine(line: HTMLElement, row: Row, state: PanelState, total: number): void {
  const on = state.picked === row.key;
  line.classList.toggle('on', on);
  const button = line.firstElementChild as HTMLButtonElement;
  button.setAttribute('aria-pressed', String(on));
  const swatch = document.createElement('i');
  swatch.style.background = row.look.color;
  const name = document.createElement('span');
  name.className = 'nm';
  name.textContent = row.look.name;
  if (row.look.tag) {
    const tag = document.createElement('em');
    tag.className = 'm';
    tag.textContent = row.look.tag;
    if (row.look.swatch) {
      const chip = document.createElement('b');
      chip.className = 'chip';
      chip.style.background = row.look.swatch;
      tag.prepend(chip);
    }
    name.append(tag);
  }
  const { taken } = row;
  const area = document.createElement('span');
  area.className = 'area';
  area.textContent = share(row.area, 1);
  const bpp = document.createElement('span');
  bpp.textContent = taken ? taken.bitsPerPixel.toFixed(2) : '';
  const size = document.createElement('b');
  size.textContent = taken
    ? `${amount(taken.bytes, state.budget)} ${unitFor(state.budget).name}`
    : '…';
  const bar = document.createElement('u');
  const fill = document.createElement('em');
  fill.style.width = `${(((taken?.bytes ?? 0) / total) * 100).toFixed(1)}%`;
  fill.style.background = row.look.color;
  bar.append(fill);
  button.replaceChildren(swatch, name, area, bpp, size, bar);
}

/**
 * Scrolls the panel up or down, and not sideways, so that a row just picked shows whole, with what
 * it can be changed to.
 */
function reveal(line: HTMLElement): void {
  let box = line.parentElement;
  while (
    box &&
    !(box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY))
  )
    box = box.parentElement;
  if (!box) return;
  const view = box.getBoundingClientRect();
  const r = line.getBoundingClientRect();
  const above = view.top - r.top;
  const below = r.bottom - view.bottom;
  if (above > 0) box.scrollTop -= above;
  else if (below > 0) box.scrollTop += Math.min(below, -above);
}

/**
 * Keeps the panel as far from its content on the right as on the left. style.css pads the right
 * by what the scroll bar takes less than the left: a thin bar takes some, one that floats over
 * the page none.
 */
export function padEvenly(): void {
  const scroller = $('side-scroll');
  new ResizeObserver(() => {
    scroller.style.setProperty('--bar', `${scroller.offsetWidth - scroller.clientWidth}px`);
  }).observe(scroller);
}

/** Brings what the row picked can be changed to to its treatment. */
function fillEditor(t: Treatment): void {
  const editor = $('row-edit');
  editor.dataset.kind = t.kind;
  $<HTMLButtonElement>('row-delete').disabled = t.kind === 'cover';
  if (t.kind === 'background') {
    const [swatch, name] = $('row-method-now').children as unknown as HTMLElement[];
    swatch.style.background = COLORS[t.method];
    name.textContent = METHOD_NAMES[t.method];
    $('row-method').setAttribute('aria-label', `方式：${METHOD_NAMES[t.method]}`);
    for (const b of all('[data-row-method]'))
      b.setAttribute('aria-checked', String(b.dataset.rowMethod === t.method));
    const strength = $<HTMLInputElement>('row-strength');
    if (!isHeld(strength)) strength.value = String(Math.round(t.strength * 100));
    $('row-strength-out').textContent = `${strength.value}%`;
  }
  if (t.kind === 'cover') {
    for (const b of all<HTMLInputElement>('input[name="row-fill"]')) b.checked = b.value === t.fill;
    const color = t.fill === 'solid' ? t.color : settings.color;
    const input = $<HTMLInputElement>('row-color');
    input.value = `#${color.map((c) => c.toString(16).padStart(2, '0')).join('')}`;
    input.classList.toggle('away', t.fill !== 'solid');
  }
}

export function renderTable(state: PanelState, select: (anchor: string) => void): void {
  onSelect = select;
  const key = JSON.stringify([state.rows, state.headerBytes, state.picked, state.budget]);
  if (key === shownTable) return;
  shownTable = key;
  const table = $('table');
  if (!table.firstElementChild) {
    const head = document.createElement('div');
    head.className = 'rh';
    head.setAttribute('aria-hidden', 'true');
    for (const text of ['区域', '面积', 'bit/像素', '大小']) {
      const span = document.createElement('span');
      span.textContent = text;
      head.append(span);
    }
    table.append(head);
  }
  const total = state.rows.reduce((s, r) => s + (r.taken?.bytes ?? 0), 0) + state.headerBytes || 1;
  const unit = unitFor(state.budget).name;
  const wanted: HTMLElement[] = [];
  for (const row of state.rows) {
    const line = lineOf(row.anchor);
    fillLine(line, row, state, total);
    wanted.push(line);
  }
  // There from the start, so that nothing below moves when the numbers come.
  if (state.rows.length > 0) {
    const line = document.createElement('div');
    line.className = 'rr head';
    const swatch = document.createElement('i');
    swatch.style.background = COLORS.header;
    const name = document.createElement('span');
    name.className = 'nm';
    name.textContent = '文件头';
    const size = document.createElement('b');
    size.textContent = state.headerBytes
      ? `${amount(state.headerBytes, state.budget)} ${unit}`
      : '…';
    line.append(swatch, name, document.createElement('span'), document.createElement('span'), size);
    wanted.push(line);
  }
  // Lines that stay are not taken out and put back: a control in them keeps the pointer and the
  // keys. One that has to move does lose them, and gets the keys back.
  const focused = document.activeElement as HTMLElement | null;
  const editor = $('row-edit');
  for (const [anchor, line] of lines)
    if (!wanted.includes(line)) {
      // The row picked has joined another, or gone: what changes it stays in the page.
      if (line.contains(editor)) table.after(editor);
      line.remove();
      lines.delete(anchor);
    }
  wanted.forEach((line, i) => {
    const at = table.children[i + 1] ?? null;
    if (at !== line) table.insertBefore(line, at);
  });
  while (table.children.length > wanted.length + 1) table.lastElementChild?.remove();
  const picked = state.rows.find((r) => r.key === state.picked && r.treatment);
  let opened: HTMLElement | null = null;
  if (picked?.treatment) {
    const line = lineOf(picked.anchor);
    if (editor.parentElement !== line) {
      line.append(editor);
      opened = line;
    }
    fillEditor(picked.treatment);
  } else if (editor.parentElement !== table.parentElement) table.after(editor);
  editor.hidden = !picked;
  if (focused?.isConnected && document.activeElement !== focused)
    focused.focus({ preventScroll: true });
  if (opened) reveal(opened);

  // Against plain compression: focus and the unmarked part, where the comparison means something.
  const box = $('cmp-box');
  const cmp = $('cmp');
  cmp.replaceChildren();
  const compared = state.rows.flatMap(({ key, look, taken }) =>
    taken &&
    (look.rank === 0 || key === '') &&
    Number.isFinite(taken.uneditedPsnr) &&
    Number.isFinite(taken.psnr)
      ? [{ name: key === '' ? '未标记区域' : look.name, ...taken }]
      : [],
  );
  const marked = state.rows.some((r) => r.key !== '');
  box.hidden = !marked || compared.length === 0;
  $('cmp-note').textContent = `同为 ${limitAmount(state.budget)} ${unit}`;
  for (const r of compared) {
    const tr = document.createElement('tr');
    const label = document.createElement('td');
    label.textContent = `${r.name} PSNR`;
    const value = document.createElement('td');
    value.append(`${decibels(r.uneditedPsnr)} → `);
    const after = document.createElement('b');
    after.textContent = `${decibels(r.psnr)} dB`;
    value.append(after);
    tr.append(label, value);
    cmp.append(tr);
  }
}
