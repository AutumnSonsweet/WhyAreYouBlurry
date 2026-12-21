// The line at the bottom of the canvas that comes and goes.

import { $ } from './dom.ts';

let timer: ReturnType<typeof setTimeout> | null = null;

/** Whether the line stays until what it says is over. */
let staying = false;

export function toast(text: string, error = false): void {
  show(text, error);
  timer = setTimeout(hide, error ? 8000 : 5000);
}

/** Shows `text` until another line takes its place, or until this is called with null. */
export function toastWhile(text: string | null): void {
  if (text !== null) {
    show(text, false);
    staying = true;
  } else if (staying) hide();
}

function show(text: string, error: boolean): void {
  const el = $('toast');
  el.textContent = text;
  el.classList.toggle('error', error);
  el.hidden = false;
  staying = false;
  if (timer) clearTimeout(timer);
  timer = null;
}

function hide(): void {
  $('toast').hidden = true;
  staying = false;
}

$('toast').addEventListener('click', hide);
