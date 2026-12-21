// Filling a hole from the colours around it, so that nothing of what was there is left: the
// pull-push scheme of Gortler et al. ("The Lumigraph", 1996). The known pixels are averaged into
// ever coarser levels, each with the share of its area that was known; coming back down, every
// pixel takes from the level above whatever it does not know itself. Smooth, exact at the rim of
// the hole, and one pass over the pixels however large the hole is.
//
// The fill reads known pixels only. A hole with none (the whole image hidden) is filled with
// mid grey.

import type { Rect, RgbaImage } from '../image.ts';

interface Level {
  width: number;
  height: number;
  /** RGB per sample. */
  colour: Float32Array;
  /** 0..1 per sample: how much of it was known. */
  known: Float32Array;
}

function coarser(fine: Level): Level {
  const width = Math.ceil(fine.width / 2);
  const height = Math.ceil(fine.height / 2);
  const colour = new Float32Array(width * height * 3);
  const known = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let weight = 0;
      let red = 0;
      let green = 0;
      let blue = 0;
      for (let cy = y * 2; cy < Math.min(fine.height, y * 2 + 2); cy++) {
        for (let cx = x * 2; cx < Math.min(fine.width, x * 2 + 2); cx++) {
          const w = fine.known[cy * fine.width + cx];
          if (w === 0) continue;
          const p = (cy * fine.width + cx) * 3;
          weight += w;
          red += w * fine.colour[p];
          green += w * fine.colour[p + 1];
          blue += w * fine.colour[p + 2];
        }
      }
      if (weight === 0) continue;
      const o = (y * width + x) * 3;
      colour[o] = red / weight;
      colour[o + 1] = green / weight;
      colour[o + 2] = blue / weight;
      known[y * width + x] = weight / 4;
    }
  }
  return { width, height, colour, known };
}

/** Give every sample of `fine` what it does not know, from `coarse` by linear interpolation. */
function fillFrom(coarse: Level, fine: Level): void {
  for (let y = 0; y < fine.height; y++) {
    const fy = Math.max(0, Math.min(coarse.height - 1, (y + 0.5) / 2 - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(coarse.height - 1, y0 + 1);
    const ty = fy - y0;
    for (let x = 0; x < fine.width; x++) {
      const i = y * fine.width + x;
      const own = fine.known[i];
      if (own >= 1) continue;
      const fx = Math.max(0, Math.min(coarse.width - 1, (x + 0.5) / 2 - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(coarse.width - 1, x0 + 1);
      const tx = fx - x0;
      const a = (y0 * coarse.width + x0) * 3;
      const b = (y0 * coarse.width + x1) * 3;
      const c = (y1 * coarse.width + x0) * 3;
      const d = (y1 * coarse.width + x1) * 3;
      for (let k = 0; k < 3; k++) {
        const top = coarse.colour[a + k] + (coarse.colour[b + k] - coarse.colour[a + k]) * tx;
        const bottom = coarse.colour[c + k] + (coarse.colour[d + k] - coarse.colour[c + k]) * tx;
        const above = top + (bottom - top) * ty;
        fine.colour[i * 3 + k] = own * fine.colour[i * 3 + k] + (1 - own) * above;
      }
      fine.known[i] = 1;
    }
  }
}

/**
 * `frame` of `image` with every hidden pixel filled in: RGB floats, row-major.
 * @param hidden one entry per pixel of `frame`, non-zero where the pixel must not be read
 */
export function inpaint(image: RgbaImage, frame: Rect, hidden: ArrayLike<number>): Float32Array {
  const width = frame.x1 - frame.x0;
  const height = frame.y1 - frame.y0;
  const base: Level = {
    width,
    height,
    colour: new Float32Array(width * height * 3),
    known: new Float32Array(width * height),
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (hidden[i]) continue;
      const p = ((frame.y0 + y) * image.width + frame.x0 + x) * 4;
      base.colour[i * 3] = image.data[p];
      base.colour[i * 3 + 1] = image.data[p + 1];
      base.colour[i * 3 + 2] = image.data[p + 2];
      base.known[i] = 1;
    }
  }
  const levels = [base];
  while (levels[levels.length - 1].width > 1 || levels[levels.length - 1].height > 1) {
    levels.push(coarser(levels[levels.length - 1]));
  }
  const top = levels[levels.length - 1];
  if (top.known[0] === 0) top.colour.fill(128);
  top.known[0] = 1;
  for (let l = levels.length - 2; l >= 0; l--) fillFrom(levels[l + 1], levels[l]);
  return base.colour;
}
