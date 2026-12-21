// Pixels read back from bitmaps through a 2D canvas: an OffscreenCanvas, in a worker too, where
// there is one; else a canvas element on the page (Safari before 16.4).

import type { RgbaImage } from '../../image.ts';
import { AreaResize } from '../../resize.ts';

/** Whether a worker can read pixels back (if the page cannot, its workers cannot either). */
export const canDecodeInWorker = (): boolean => typeof OffscreenCanvas !== 'undefined';

/** Most pixels read back at once when a bitmap is resized. */
const BAND_PIXELS = 1 << 22;

export function context2d(width: number, height: number) {
  let canvas: OffscreenCanvas | HTMLCanvasElement;
  if (typeof OffscreenCanvas !== 'undefined') canvas = new OffscreenCanvas(width, height);
  else if (typeof document !== 'undefined') {
    canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
  } else throw new Error('no canvas to read pixels with');
  const context = canvas.getContext('2d', { willReadFrequently: true }) as
    | OffscreenCanvasRenderingContext2D
    | CanvasRenderingContext2D
    | null;
  if (!context) throw new Error('no 2d context');
  return context;
}

export function pixelsOf(bitmap: ImageBitmap): RgbaImage {
  const { width, height } = bitmap;
  const context = context2d(width, height);
  context.drawImage(bitmap, 0, 0);
  const data = context.getImageData(0, 0, width, height, { colorSpace: 'srgb' }).data;
  return { width, height, data };
}

/**
 * The bitmap at width × height, area-averaged (resize.ts) from its pixels as they are: read back a
 * band of rows at a time, unscaled, so that every browser resizes the same bytes the same way.
 */
export function resizedByArea(bitmap: ImageBitmap, width: number, height: number): RgbaImage {
  const across = bitmap.width;
  const rows = Math.max(1, Math.min(bitmap.height, Math.floor(BAND_PIXELS / across)));
  const context = context2d(across, rows);
  context.imageSmoothingEnabled = false;
  const resize = new AreaResize(across, bitmap.height, width, height);
  for (let y = 0; y < bitmap.height; y += rows) {
    const band = Math.min(rows, bitmap.height - y);
    context.drawImage(bitmap, 0, y, across, band, 0, 0, across, band);
    resize.add(context.getImageData(0, 0, across, band, { colorSpace: 'srgb' }).data);
  }
  return resize.finish();
}
