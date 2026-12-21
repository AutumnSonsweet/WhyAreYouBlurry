// Pictures laid over the canvas: the colours of the regions and the rate map.

import type { Labels } from '../app/labels.ts';
import type { RateBlocks } from '../app/rate-blocks.ts';
import { heat } from '../app/rate-blocks.ts';
import { isEmpty, type Rect } from '../image.ts';

/** A colour as a pixel of ImageData read as 32-bit numbers (little-endian). */
export function pixel(hex: string, alpha: number): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const swapped = ((n & 255) << 16) | (n & 0xff00) | (n >> 16);
  return ((Math.round(alpha * 255) << 24) | swapped) >>> 0;
}

/**
 * A colour for each owner of a Labels (0 first, for what no region marks), as a canvas of its
 * size. Kept between calls: with the same colours, only what changed since the last call
 * (Labels.takeChanged()) is drawn again, so that a stroke costs what it touches.
 */
export class TintRaster {
  private labels: Labels | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private image: ImageData | null = null;
  private colors: readonly number[] = [];

  draw(labels: Labels, colors: readonly number[]): HTMLCanvasElement {
    const { width, height, owner } = labels;
    const kept = labels === this.labels && this.colors.every((c, i) => colors[i] === c);
    this.labels = labels;
    this.colors = colors;
    let rect: Rect = labels.takeChanged();
    if (!this.canvas || !this.image || this.image.width !== width || this.image.height !== height) {
      this.image = new ImageData(width, height);
      this.canvas = document.createElement('canvas');
      this.canvas.width = width;
      this.canvas.height = height;
      rect = { x0: 0, y0: 0, x1: width, y1: height };
    } else if (!kept) rect = { x0: 0, y0: 0, x1: width, y1: height };
    if (isEmpty(rect)) return this.canvas;
    const out = new Uint32Array(this.image.data.buffer);
    for (let y = rect.y0; y < rect.y1; y++)
      for (let p = y * width + rect.x0; p < y * width + rect.x1; p++) out[p] = colors[owner[p]];
    this.canvas
      .getContext('2d')
      ?.putImageData(this.image, 0, 0, rect.x0, rect.y0, rect.x1 - rect.x0, rect.y1 - rect.y0);
    return this.canvas;
  }
}

/** The rate map, a pixel per block. */
export function rateImage(blocks: RateBlocks): HTMLCanvasElement {
  const { across, down, bitsPerPixel, top } = blocks;
  const canvas = document.createElement('canvas');
  canvas.width = across;
  canvas.height = down;
  const image = new ImageData(across, down);
  bitsPerPixel.forEach((bpp, i) => {
    image.data.set([...heat(bpp / top), 255], i * 4);
  });
  canvas.getContext('2d')?.putImageData(image, 0, 0);
  return canvas;
}
