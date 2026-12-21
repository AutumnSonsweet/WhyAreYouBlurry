// What the canvas shows: the result, the original or plain compression, and what lies over it.

import { renderImage, renderStatus } from './draw.ts';
import { renderTools } from './draw-tools.ts';
import { persist } from './edits.ts';
import { flash, renderMarks } from './marks.ts';
import { page } from './page.ts';
import { decodeJpeg, type OpenPicture } from './picture.ts';
import { renderRate } from './rate.ts';
import { settings } from './settings.ts';

export function setViewing(next: OpenPicture['viewing']): void {
  const { picture } = page;
  if (!picture || picture.viewing === next) return;
  picture.viewing = next;
  if (next === 'plain') void decodePlain(picture);
  renderImage();
  renderMarks();
  renderRate();
  renderTools();
  renderStatus();
}

/** Back and forth between one view and the result. */
export function toggleViewing(view: 'original' | 'plain'): void {
  setViewing(page.picture?.viewing === view ? 'result' : view);
}

/** Decodes plain compression for the canvas, unless it has been. */
export async function decodePlain(picture: OpenPicture): Promise<void> {
  const { plain } = picture;
  if (!plain || plain.bitmap) return;
  const bitmap = await decodeJpeg(plain.bytes);
  if (picture.plain !== plain || plain.bitmap) {
    bitmap?.close();
    return;
  }
  plain.bitmap = bitmap;
  if (page.picture === picture) renderImage();
}

export function toggleRegions(): void {
  settings.regions = !settings.regions;
  renderMarks();
  if (settings.regions) flash({ kind: 'all' });
  renderTools();
  persist();
}

export function toggleRate(): void {
  settings.rate = !settings.rate;
  if (settings.rate) setViewing('result');
  renderRate();
  renderTools();
  persist();
}
