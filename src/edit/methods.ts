// What each background method does, in one table: a method changes the pixels, or the weight of
// the blocks, or both. A new method is a new entry here (and its name in document.ts); the
// renderer, the session and the allocation know none of them by name.

import type { Rect, RgbaImage } from '../image.ts';
import { blurReach, blurRegion } from './blur.ts';
import type { BackgroundMethod } from './document.ts';
import { mosaicRegion } from './mosaic.ts';
import { MAX_SMOOTH_RADIUS, smoothRegion } from './smooth.ts';

export interface PixelMethod {
  /** Pixels around a pixel that the method reads, in each direction. */
  reach(strength: number, image: RgbaImage): number;
  /**
   * RGB bytes of `rect`, row-major, after the method at `strength` (0..1). A pixel's result must
   * not depend on `rect`.
   */
  apply(image: RgbaImage, rect: Rect, strength: number): Uint8ClampedArray;
  /**
   * Side of the squares, on a grid from the image's corner, that the method turns into one colour
   * each. A region's outline snaps to them, and they are left out of the blockiness check: their
   * steps are asked for. Absent for methods that leave no such squares.
   */
  tile?(strength: number, image: RgbaImage): number;
}

export interface Method {
  /** How the method changes the pixels; null when it leaves them alone. */
  readonly pixels: PixelMethod | null;
  /** Whether the region's blocks weigh less when the bytes are shared out, by its strength. */
  readonly lighter: boolean;
}

const longerSide = (image: RgbaImage): number => Math.max(image.width, image.height);

/** Sigma of the strongest blur, as a share of the longer side of the image. */
export const MAX_BLUR_SIGMA = 1 / 200;
const blurSigma = (strength: number, image: RgbaImage): number =>
  strength * MAX_BLUR_SIGMA * longerSide(image);

/** Window radius of the smoothing, as a share of the longer side. */
const SMOOTH_RADIUS = 1 / 120;
/** Luma deviation, in grey levels, that the strongest smoothing still treats as texture. */
const MAX_SMOOTH_DEVIATION = 40;
const smoothRadius = (image: RgbaImage): number =>
  Math.max(2, Math.min(MAX_SMOOTH_RADIUS, Math.round(SMOOTH_RADIUS * longerSide(image))));

/**
 * Mosaic squares are multiples of this: the area one chroma block covers at 4:2:0, so that every
 * block inside a square is flat in all three components.
 */
export const MOSAIC_STEP = 16;
/** Side of the largest mosaic square, as a share of the longer side. */
const MAX_MOSAIC_SIDE = 1 / 50;
const mosaicSide = (strength: number, image: RgbaImage): number =>
  MOSAIC_STEP *
  Math.max(1, Math.round((strength * MAX_MOSAIC_SIDE * longerSide(image)) / MOSAIC_STEP));

export const METHODS: Readonly<Record<BackgroundMethod, Method>> = {
  blur: {
    pixels: {
      reach: (strength, image) => blurReach(blurSigma(strength, image)),
      apply: (image, rect, strength) => blurRegion(image, rect, blurSigma(strength, image)),
    },
    lighter: false,
  },
  smooth: {
    pixels: {
      reach: (_strength, image) => 2 * smoothRadius(image),
      apply: (image, rect, strength) =>
        smoothRegion(image, rect, smoothRadius(image), (strength * MAX_SMOOTH_DEVIATION) ** 2),
    },
    lighter: false,
  },
  coarse: { pixels: null, lighter: true },
  mosaic: {
    pixels: {
      reach: mosaicSide,
      apply: (image, rect, strength) => mosaicRegion(image, rect, mosaicSide(strength, image)),
      tile: mosaicSide,
    },
    lighter: false,
  },
};
