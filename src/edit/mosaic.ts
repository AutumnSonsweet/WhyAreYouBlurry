// Pixelation: the image as squares of one colour each, the mean of what they cover. The squares
// sit on a grid from the image's top left corner, so with a side that is a multiple of the
// encoder's block size every block inside them is flat and costs next to nothing.

import type { Rect, RgbaImage } from '../image.ts';

/** The pixels of `rect` after pixelating `image` in squares of `side` pixels: RGB bytes, row-major. */
export function mosaicRegion(image: RgbaImage, rect: Rect, side: number): Uint8ClampedArray {
  const width = rect.x1 - rect.x0;
  const out = new Uint8ClampedArray(width * (rect.y1 - rect.y0) * 3);
  const { data } = image;
  for (let sy = Math.floor(rect.y0 / side) * side; sy < rect.y1; sy += side) {
    const bottom = Math.min(image.height, sy + side);
    for (let sx = Math.floor(rect.x0 / side) * side; sx < rect.x1; sx += side) {
      const right = Math.min(image.width, sx + side);
      let red = 0;
      let green = 0;
      let blue = 0;
      for (let y = sy; y < bottom; y++) {
        for (let p = (y * image.width + sx) * 4; p < (y * image.width + right) * 4; p += 4) {
          red += data[p];
          green += data[p + 1];
          blue += data[p + 2];
        }
      }
      const count = (right - sx) * (bottom - sy);
      red = Math.round(red / count);
      green = Math.round(green / count);
      blue = Math.round(blue / count);
      for (let y = Math.max(sy, rect.y0); y < Math.min(bottom, rect.y1); y++) {
        const row = (y - rect.y0) * width;
        for (let x = Math.max(sx, rect.x0); x < Math.min(right, rect.x1); x++) {
          const o = (row + x - rect.x0) * 3;
          out[o] = red;
          out[o + 1] = green;
          out[o + 2] = blue;
        }
      }
    }
  }
  return out;
}
