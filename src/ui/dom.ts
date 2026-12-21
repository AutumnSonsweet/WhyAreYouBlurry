// Elements of the page, by id and by selector.

export const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;

export const all = <T extends HTMLElement = HTMLElement>(selector: string) => [
  ...document.querySelectorAll<T>(selector),
];

let held: EventTarget | null = null;
let watching = false;

/**
 * Whether the pointer is down on `input`, a slider: until it lets go, what it shows is the hand's,
 * and drawing the page again leaves it alone.
 */
export function isHeld(input: Element): boolean {
  if (!watching) {
    watching = true;
    document.addEventListener(
      'pointerdown',
      (e) => {
        held = e.target;
      },
      true,
    );
    for (const type of ['pointerup', 'pointercancel'])
      window.addEventListener(
        type,
        () => {
          held = null;
        },
        true,
      );
  }
  return held === input;
}
