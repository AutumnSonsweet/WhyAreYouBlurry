// What opens from a button and closes again: the menus and the drop-downs of the ribbon. One is
// open at a time. Opening one moves nothing else: they lie over the page.

import { stage } from './page.ts';

let current: Drop | null = null;
/** The last thing pressed was a key. */
let byKeys = false;

export class Drop {
  readonly button: HTMLElement;
  readonly pop: HTMLElement;
  private readonly opened: () => void;

  /** `opened` is called before it shows. A `pop` of class "pull" is put below the button. */
  constructor(button: HTMLElement, pop: HTMLElement, opened: () => void = () => {}) {
    this.button = button;
    this.pop = pop;
    this.opened = opened;
    button.addEventListener('click', () => (this.isOpen ? this.close() : this.open()));
  }

  get isOpen(): boolean {
    return current === this;
  }

  open(): void {
    current?.close();
    this.opened();
    current = this;
    this.pop.hidden = false;
    this.button.setAttribute('aria-expanded', 'true');
    if (this.pop.classList.contains('pull')) this.place();
    const first = '[role^="menuitem"]:not(:disabled)';
    const at = this.pop.querySelector(`[aria-checked="true"][role="menuitemradio"]`);
    ((at ?? this.pop.querySelector(first)) as HTMLElement | null)?.focus();
  }

  close(): void {
    if (!this.isOpen) return;
    current = null;
    const focused = document.activeElement as HTMLElement | null;
    if (this.pop.contains(focused)) {
      // The keyboard goes on from the button; after a click the keys are the canvas's again.
      if (byKeys) this.button.focus();
      else focused?.blur();
    }
    this.pop.hidden = true;
    this.button.setAttribute('aria-expanded', 'false');
  }

  /**
   * Below the button, inside the window; above it where there is no room below and there is above.
   * Where the button does not show, style.css places it.
   */
  private place(): void {
    const { pop } = this;
    const button = this.button.getBoundingClientRect();
    if (button.width === 0) {
      pop.style.left = pop.style.top = '';
      return;
    }
    const left = Math.min(window.innerWidth - pop.offsetWidth - 8, button.left);
    pop.style.left = `${Math.max(8, left)}px`;
    const below = button.bottom + 4;
    const above = button.top - 4 - pop.offsetHeight;
    const room = below + pop.offsetHeight <= window.innerHeight - 8 || above < 8;
    pop.style.top = `${room ? below : above}px`;
  }
}

export function closeDrop(): void {
  current?.close();
}

// A press elsewhere closes it, and is otherwise lost only on the canvas: there a click would
// leave a dot that nobody wanted, while a drag is a stroke.
document.addEventListener(
  'pointerdown',
  (e) => {
    byKeys = false;
    const target = e.target as Element;
    if (!current || current.pop.contains(target) || current.button.contains(target)) return;
    if (target.closest('.menu') && current.button.closest('.menubar')) return;
    current.close();
    if (target.closest('#stage')) stage.pressCloses();
  },
  true,
);
window.addEventListener('resize', closeDrop);

window.addEventListener(
  'keydown',
  () => {
    byKeys = true;
  },
  true,
);

// Arrow keys go through the items of a menu.
document.addEventListener('keydown', (e) => {
  const menu = (e.target as Element | null)?.closest('[role="menu"]');
  if (!menu) return;
  const items = [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)')];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[e.key];
  if (to === undefined || items.length === 0) return;
  e.preventDefault();
  items[(to + items.length) % items.length].focus();
});
