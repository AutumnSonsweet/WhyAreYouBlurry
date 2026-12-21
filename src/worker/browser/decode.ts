// Decoding in the browser: the platform's decoder through createImageBitmap, which reads every
// format the browser shows. EXIF orientation is taken out before and applied after (input/exif.ts),
// so every browser turns pictures the same way, as the command line tool does.
//
// Pixels are read back through a canvas (canvas.ts): an OffscreenCanvas in a worker. Browsers
// without one (Safari before 16.4) decode on the page instead, with a canvas element.

import { decodeFailure, decodeSize, formatName, intake, tooLarge } from '../../app/intake.ts';
import type { RgbaImage } from '../../image.ts';
import { applyOrientation } from '../../input/exif.ts';
import { flattenOntoWhite, MAX_SIDE, MAX_SOURCE_PIXELS } from '../../input/load.ts';
import { resize } from '../../resize.ts';
import { context2d, pixelsOf } from './canvas.ts';

export type Decoded =
  | { ok: false; message: string }
  | {
      ok: true;
      image: RgbaImage;
      notes: string[];
    };

const BASE: ImageBitmapOptions = {
  imageOrientation: 'from-image',
  premultiplyAlpha: 'none',
  colorSpaceConversion: 'default',
};

export async function decode(bytes: Uint8Array, name: string): Promise<Decoded> {
  const info = intake(bytes, name);
  if (!info.ok) return info;
  const blob = new Blob([info.bytes as Uint8Array<ArrayBuffer>]);
  const notes = [...info.notes];
  let bitmap: ImageBitmap;
  try {
    const scaled = info.size ? decodeSize(info.size.width, info.size.height) : null;
    bitmap = await createImageBitmap(
      blob,
      scaled && info.size && scaled.width !== info.size.width
        ? { ...BASE, resizeWidth: scaled.width, resizeHeight: scaled.height, resizeQuality: 'high' }
        : BASE,
    );
  } catch {
    return { ok: false, message: decodeFailure(info.format, bytes) };
  }
  let fileWidth = info.size?.width ?? bitmap.width;
  let fileHeight = info.size?.height ?? bitmap.height;
  if (!info.size) {
    // The header did not say (AVIF, HEIC, TIFF): check now, and scale down if need be.
    if (
      fileWidth > MAX_SIDE ||
      fileHeight > MAX_SIDE ||
      fileWidth * fileHeight > MAX_SOURCE_PIXELS
    ) {
      bitmap.close();
      return { ok: false, message: tooLarge(fileWidth, fileHeight) };
    }
    const scaled = decodeSize(fileWidth, fileHeight);
    if (scaled.width !== fileWidth) {
      const smaller = await createImageBitmap(bitmap, {
        resizeWidth: scaled.width,
        resizeHeight: scaled.height,
        resizeQuality: 'high',
      });
      bitmap.close();
      bitmap = smaller;
    }
  }
  if (bitmap.width < 1 || bitmap.height < 1) {
    bitmap.close();
    return { ok: false, message: `${formatName(info.format)} 的宽或高是 0` };
  }
  let image: RgbaImage;
  try {
    image = pixelsOf(bitmap);
  } finally {
    bitmap.close();
  }
  if (flattenOntoWhite(image)) notes.push('透明的地方按白色处理');
  image = applyOrientation(image, info.orientation);
  if (info.orientation >= 5) [fileWidth, fileHeight] = [fileHeight, fileWidth];
  if (image.width !== fileWidth) notes.push(`图很大，按 ${image.width} × ${image.height} 处理`);
  return { ok: true, image, notes };
}

/**
 * A copy of `image` scaled to about `pixels` pixels, smoothly: by the browser where a worker has
 * a canvas, else with the resampler the sessions use (slower).
 */
export async function scaledCopy(image: RgbaImage, pixels: number): Promise<RgbaImage> {
  const f = Math.sqrt(pixels / (image.width * image.height));
  const width = Math.max(1, Math.round(image.width * f));
  const height = Math.max(1, Math.round(image.height * f));
  if (typeof OffscreenCanvas === 'undefined') return resize(image, width, height);
  const source = await createImageBitmap(
    new ImageData(image.data as Uint8ClampedArray<ArrayBuffer>, image.width, image.height),
  );
  const context = context2d(width, height);
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, width, height);
  source.close();
  return { width, height, data: context.getImageData(0, 0, width, height).data };
}
