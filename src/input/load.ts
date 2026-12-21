// From the bytes of a file to pixels ready for editing: upright, opaque, of a size that can be
// handled, or a reason why not.

import type { RgbaImage } from '../image.ts';
import { MAX_SIDE } from '../jpeg/codec.ts';
import { applyOrientation, type Orientation, orientationOf } from './exif.ts';
import {
  headerSize,
  type ImageFormat,
  isComplete,
  jpegComponents,
  type OtherFormat,
  sniff,
} from './sniff.ts';

/** Pixel decoders of the platform. They return the stored pixels, not turned by EXIF. */
export type Decoders = Record<ImageFormat, (bytes: Uint8Array) => Promise<RgbaImage>>;

/** Refused before decoding: 64 megapixels of RGBA are 256 MB. */
export const MAX_SOURCE_PIXELS = 64e6;
/** Longest side: what the output may have, so that any size on the way down is possible. */
export { MAX_SIDE };

export type LoadFailure =
  | { ok: false; reason: 'empty' }
  | { ok: false; reason: 'not-an-image' }
  | { ok: false; reason: 'unsupported-format'; format: OtherFormat }
  | { ok: false; reason: 'bad-header'; format: ImageFormat }
  /** The header is whole but says the picture is 0 pixels wide or high. */
  | { ok: false; reason: 'no-pixels'; format: ImageFormat }
  | { ok: false; reason: 'truncated'; format: ImageFormat }
  | { ok: false; reason: 'too-large'; width: number; height: number; maxPixels: number }
  /** A JPEG in CMYK or YCCK that the platform's decoder does not turn into RGB. */
  | { ok: false; reason: 'cmyk' }
  /** The decoder gave up: the data is damaged or uses something it does not support. `detail` is
   *  the decoder's own words, for logs; not meant for the user. */
  | { ok: false; reason: 'decode-failed'; format: ImageFormat; detail: string };

export interface Loaded {
  ok: true;
  /** Upright and opaque. */
  image: RgbaImage;
  format: ImageFormat;
  /** The EXIF orientation that was applied. */
  orientation: Orientation;
  /** Some pixels were translucent and now sit on white. */
  hadAlpha: boolean;
}

/** Composite translucent pixels onto white, in place. Returns whether there were any. */
export function flattenOntoWhite(image: RgbaImage): boolean {
  const { data } = image;
  let found = false;
  for (let p = 3; p < data.length; p += 4) {
    const a = data[p];
    if (a === 255) continue;
    found = true;
    const white = 255 * (255 - a);
    data[p - 3] = Math.round((data[p - 3] * a + white) / 255);
    data[p - 2] = Math.round((data[p - 2] * a + white) / 255);
    data[p - 1] = Math.round((data[p - 1] * a + white) / 255);
    data[p] = 255;
  }
  return found;
}

export async function loadImage(
  bytes: Uint8Array,
  decoders: Decoders,
  maxPixels = MAX_SOURCE_PIXELS,
): Promise<Loaded | LoadFailure> {
  if (bytes.length === 0) return { ok: false, reason: 'empty' };
  const format = sniff(bytes);
  if (format === null) return { ok: false, reason: 'not-an-image' };
  if (format !== 'png' && format !== 'jpeg')
    return { ok: false, reason: 'unsupported-format', format };
  const size = headerSize(bytes, format);
  if (!size) return { ok: false, reason: 'bad-header', format };
  if (size.width < 1 || size.height < 1) return { ok: false, reason: 'no-pixels', format };
  if (size.width > MAX_SIDE || size.height > MAX_SIDE || size.width * size.height > maxPixels) {
    return { ok: false, reason: 'too-large', ...size, maxPixels };
  }
  if (!isComplete(bytes, format)) return { ok: false, reason: 'truncated', format };

  let stored: RgbaImage;
  try {
    stored = await decoders[format](bytes);
  } catch (error) {
    if (format === 'jpeg' && jpegComponents(bytes) === 4) return { ok: false, reason: 'cmyk' };
    const detail =
      error instanceof Error ? error.message : (error as { message?: string })?.message;
    return { ok: false, reason: 'decode-failed', format, detail: detail ?? String(error) };
  }
  if (stored.width !== size.width || stored.height !== size.height) {
    return { ok: false, reason: 'decode-failed', format, detail: 'size differs from the header' };
  }
  const hadAlpha = flattenOntoWhite(stored);
  const orientation = orientationOf(bytes, format);
  return { ok: true, image: applyOrientation(stored, orientation), format, orientation, hadAlpha };
}
