// The layout below 1000 px wide: phones, and tablets held upright. Two rows on top (menu, file
// name, undo, redo, export; then the size against the limit, which pulls the region table down
// from the top), the canvas, and five buttons at the bottom. The tool in use, tapped again, shows
// all its settings over the canvas. Drop-downs are their choices side by side there, and in the
// row picked in the region table.
//
// The controls are the desktop's own. Below 1000 px they move into the phone's bars, and back
// above it, so each control exists once and keeps its id, its state and its handlers. On a desktop
// nothing moves. The width is the one of the media query in style.css.

import { $ } from './dom.ts';

export const PHONE_QUERY = '(max-width: 999px)';

/** What moves below 1000 px: [the control, its place there, before which child (or last)]. */
const MOVES: readonly [string, string, string | null][] = [
  ['#undo', '#m-row', null],
  ['#redo', '#m-row', null],
  ['#export', '#m-row', null],
  ['[data-tool="focus"]', '#m-tools', '#m-sep'],
  ['[data-tool="background"]', '#m-tools', '#m-sep'],
  ['[data-tool="eraser"]', '#m-tools', '#m-sep'],
  ['#subject', '#m-tools', '#m-size'],
  ['#method-box', '#m-sheet-method', null],
  ['#row-methods', '#row-edit', '#row-method'],
  ['#rest', '#m-sheet-rest', null],
  ['#shapes', '#m-sheet-shape', null],
  ['#size-row', '#m-sheet-brush', null],
  ['[data-view="regions"]', '#m-views', null],
  ['[data-view="plain"]', '#m-views', null],
  ['[data-view="rate"]', '#m-views', null],
  ['#info', '#m-note', '#m-hint'],
  ['#busy', '#m-note', '#m-hint'],
];

export interface PhoneView {
  /** The file name, or the name of the page when no picture is open. */
  name: string;
  tool: 'focus' | 'background' | 'eraser';
  /** What 背景 does. */
  method: { name: string; color: string };
  /** Brush diameter in picture pixels. */
  brush: number;
  /** The tool's name and what it does, as in the status bar of the desktop. */
  title: string;
  how: string;
}

export class PhoneLayout {
  private readonly query = matchMedia(PHONE_QUERY);
  private readonly moves: {
    node: Element;
    parent: Element;
    before: Element | null;
    /** Where the control stands on a desktop, once it has moved. */
    mark: Comment | null;
  }[];
  private readonly app = $('app');
  private readonly sheet = $('m-sheet');
  /** What the sub-label of 背景 was last fitted for. */
  private fitted = '';
  private readonly changed: (phone: boolean) => void;

  /**
   * `changed` is told whether the phone layout is on, at the start and whenever that changes;
   * `pressed`, that the press under way on the canvas has closed the settings.
   */
  constructor(changed: (phone: boolean) => void, pressed: () => void) {
    this.changed = changed;
    this.moves = MOVES.map(([what, where, before]) => {
      const node = document.querySelector(what);
      const parent = document.querySelector(where);
      if (!node || !parent) throw new Error(`phone layout: ${node ? where : what} missing`);
      return { node, parent, before: before ? document.querySelector(before) : null, mark: null };
    });
    this.query.addEventListener('change', () => this.place());
    $('m-sum').addEventListener('click', () => this.setTable(!this.tableOpen));
    $('m-size').addEventListener('click', () => this.toggleSettings());
    // A press elsewhere closes the settings, as it does a menu.
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (!this.active || !this.settingsOpen) return;
        const target = e.target as Element;
        // The tool buttons open and close the settings themselves.
        if (target.closest('#m-sheet, #m-size, #m-tools [data-tool]')) return;
        this.setSettings(false);
        if (target.closest('#stage')) pressed();
      },
      true,
    );
    new ResizeObserver(() => {
      this.fitted = '';
      this.fitLabel();
    }).observe($('m-tools'));
    this.place();
  }

  get active(): boolean {
    return this.query.matches;
  }

  get settingsOpen(): boolean {
    return !this.sheet.hidden;
  }

  get tableOpen(): boolean {
    return this.app.classList.contains('dropped');
  }

  /** Shows or hides the settings of the tool in use; showing them puts the table away. */
  setSettings(open: boolean): void {
    if (open) this.setTable(false);
    this.sheet.hidden = !open;
    this.app.classList.toggle('sheeted', open);
    $('m-size').setAttribute('aria-expanded', String(open));
  }

  toggleSettings(): void {
    this.setSettings(!this.settingsOpen);
  }

  /** Pulls the region table down from the top bar, or puts it back. */
  setTable(open: boolean): void {
    if (open) this.setSettings(false);
    this.app.classList.toggle('dropped', open);
    $('m-sum').setAttribute('aria-expanded', String(open));
  }

  closeAll(): void {
    this.setSettings(false);
    this.setTable(false);
  }

  /** Writes what the phone's own parts show. */
  render(view: PhoneView): void {
    $('m-doc').textContent = view.name;
    this.sheet.dataset.for = view.tool;
    $('m-sheet-name').textContent = view.title;
    $('m-sheet-how').textContent = view.how;
    $('m-hint').textContent = `${view.title}：${view.how}`;
    $('m-size-px').textContent = `${view.brush} px`;
    $('m-size').setAttribute('aria-label', `画笔大小 ${view.brush} px`);
    const [swatch, name] = $('m-method').children as unknown as [HTMLElement, HTMLElement];
    swatch.style.background = view.method.color;
    name.textContent = view.method.name;
    this.fitLabel();
  }

  /**
   * The sub-label under 背景 says what it does, with its colour and, while it is the tool in
   * use, an arrow for the settings. Where the button is too narrow for all of it, the arrow goes
   * first, then the colour.
   */
  private fitLabel(): void {
    if (!this.active) return;
    const sub = $('m-method');
    const pressed = sub.closest('[aria-pressed="true"]') !== null;
    const key = `${sub.textContent}|${pressed}`;
    if (key === this.fitted) return;
    this.fitted = key;
    const [swatch, , arrow] = sub.children as unknown as [Element, Element, Element];
    arrow.toggleAttribute('hidden', !pressed);
    swatch.toggleAttribute('hidden', false);
    const over = () => sub.scrollWidth > sub.clientWidth + 0.5;
    if (over()) arrow.toggleAttribute('hidden', true);
    if (over()) swatch.toggleAttribute('hidden', true);
  }

  /** Puts the controls where the layout in force wants them. */
  private place(): void {
    const phone = this.active;
    for (const m of this.moves) {
      if (phone) {
        if (!m.mark) {
          m.mark = document.createComment('');
          m.node.before(m.mark);
        }
        m.parent.insertBefore(m.node, m.before);
      } else m.mark?.after(m.node);
    }
    if (!phone) this.closeAll();
    this.fitted = '';
    this.changed(phone);
  }
}
