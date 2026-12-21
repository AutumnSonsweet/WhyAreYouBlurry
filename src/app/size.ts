// The size of the output as a share of the picture's, as the page asks for it.

import { MAX_OUTPUT_PIXELS, type Size } from '../session.ts';

/** The picture at `percent` of its width and height; null if that is more than can be written. */
export function sizeAt(source: Size, percent: number): Size | null {
  const scaled = (side: number) => Math.max(1, Math.round((side * percent) / 100));
  const size = { width: scaled(source.width), height: scaled(source.height) };
  return size.width * size.height <= MAX_OUTPUT_PIXELS ? size : null;
}

/** What to type for `size`: a whole number if that gives it, else one with a decimal. */
export function percentOf(source: Size, size: Size): number {
  const percent = (size.width / source.width) * 100;
  const whole = sizeAt(source, Math.round(percent));
  if (whole?.width === size.width && whole.height === size.height) return Math.round(percent);
  return Math.round(percent * 10) / 10;
}

/** The largest whole percentage that can be written. */
export function maxPercent(source: Size): number {
  let percent = 100;
  while (percent > 1 && !sizeAt(source, percent)) percent--;
  return percent;
}

/** A percentage typed by hand, from 1 to 100, with or without the sign; null for anything else. */
export function parsePercent(text: string): number | null {
  const m = /^\s*(\d+(?:\.\d*)?|\.\d+)\s*[%％]?\s*$/.exec(text);
  const percent = m ? Number(m[1]) : Number.NaN;
  return percent >= 1 && percent <= 100 ? percent : null;
}
