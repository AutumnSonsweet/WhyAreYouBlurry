// The one EXIF field that changes pixels: how a camera asks for its image to be turned.

import { createImage, type RgbaImage } from '../image.ts';
import {
  findJpegSegment,
  type ImageFormat,
  type OtherFormat,
  pngChunk,
  type Span,
  webpChunk,
} from './sniff.ts';

type Format = ImageFormat | OtherFormat;

/** EXIF orientation, 1..8; 1 = as stored. */
export type Orientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

const ORIENTATION_TAG = 0x0112;

/** Orientation recorded in a file's EXIF block; 1 when there is none or it cannot be read. */
export function orientationOf(bytes: Uint8Array, format: Format): Orientation {
  const entry = orientationEntry(bytes, format);
  if (!entry) return 1;
  const value = entry.little
    ? bytes[entry.offset] | (bytes[entry.offset + 1] << 8)
    : (bytes[entry.offset] << 8) | bytes[entry.offset + 1];
  return value >= 1 && value <= 8 ? (value as Orientation) : 1;
}

/**
 * A copy of a file whose EXIF block asks for no turning, for decoders that would turn the picture
 * themselves, as some browsers do for some formats: the pixels come out as stored, to be turned by
 * applyOrientation(). The bytes themselves when there is no orientation to take out.
 */
export function withoutOrientation(bytes: Uint8Array, format: Format): Uint8Array {
  const entry = orientationEntry(bytes, format);
  if (!entry) return bytes;
  if (format === 'png') {
    // A chunk has a checksum over it: the whole chunk goes instead.
    const chunk = pngChunk(bytes, 'eXIf') as Span;
    const from = chunk.start - 8;
    const to = chunk.start + chunk.length + 4;
    const copy = new Uint8Array(bytes.length - (to - from));
    copy.set(bytes.subarray(0, from));
    copy.set(bytes.subarray(to), from);
    return copy;
  }
  const copy = bytes.slice();
  copy[entry.offset] = entry.little ? 1 : 0;
  copy[entry.offset + 1] = entry.little ? 0 : 1;
  return copy;
}

const EXIF_HEADER = 'Exif\0\0';

/** The EXIF block of a file, from its byte order mark on; null if there is none. */
function exifBlock(bytes: Uint8Array, format: Format): Span | null {
  const prefixed = (start: number) =>
    String.fromCharCode(...bytes.subarray(start, start + 6)) === EXIF_HEADER;
  const after = ({ start, length }: Span) => ({ start: start + 6, length: length - 6 });
  switch (format) {
    case 'jpeg': {
      const isExif = (marker: number, start: number) => marker === 0xe1 && prefixed(start);
      const segment = findJpegSegment(bytes, isExif);
      return segment && after(segment);
    }
    case 'png':
      return pngChunk(bytes, 'eXIf');
    case 'webp': {
      // The header of JPEG does not belong here, but some programs write it.
      const chunk = webpChunk(bytes, 'EXIF');
      return chunk && prefixed(chunk.start) ? after(chunk) : chunk;
    }
    default:
      // AVIF and HEIC turn pictures by a property of their own, which decoders follow.
      return null;
  }
}

/** Where the value of the orientation tag is, and in which byte order; null if there is none. */
function orientationEntry(
  bytes: Uint8Array,
  format: Format,
): { offset: number; little: boolean } | null {
  const block = exifBlock(bytes, format);
  if (!block) return null;
  const tiff = block.start;
  const end = block.start + block.length;
  if (tiff + 8 > end) return null;
  const order = String.fromCharCode(bytes[tiff], bytes[tiff + 1]);
  if (order !== 'II' && order !== 'MM') return null;
  const little = order === 'II';
  const u16 = (p: number) =>
    little ? bytes[p] | (bytes[p + 1] << 8) : (bytes[p] << 8) | bytes[p + 1];
  const u32 = (p: number) => (little ? u16(p) + u16(p + 2) * 65536 : u16(p) * 65536 + u16(p + 2));
  if (u16(tiff + 2) !== 42) return null;
  const ifd = tiff + u32(tiff + 4);
  if (ifd + 2 > end) return null;
  const entries = u16(ifd);
  for (let i = 0; i < entries; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > end) return null;
    if (u16(entry) === ORIENTATION_TAG) return { offset: entry + 8, little };
  }
  return null;
}

/** The image turned the way `orientation` asks; the same object for orientation 1. */
export function applyOrientation(image: RgbaImage, orientation: Orientation): RgbaImage {
  if (orientation === 1) return image;
  const { width: w, height: h } = image;
  const swaps = orientation >= 5;
  const out = createImage(swaps ? h : w, swaps ? w : h);
  const src = image.data;
  const dst = out.data;
  for (let y = 0; y < out.height; y++) {
    for (let x = 0; x < out.width; x++) {
      let sx: number;
      let sy: number;
      switch (orientation) {
        case 2: // mirrored left to right
          sx = w - 1 - x;
          sy = y;
          break;
        case 3: // turned 180 degrees
          sx = w - 1 - x;
          sy = h - 1 - y;
          break;
        case 4: // mirrored top to bottom
          sx = x;
          sy = h - 1 - y;
          break;
        case 5: // mirrored along the main diagonal
          sx = y;
          sy = x;
          break;
        case 6: // turned 90 degrees clockwise
          sx = y;
          sy = h - 1 - x;
          break;
        case 7: // mirrored along the other diagonal
          sx = w - 1 - y;
          sy = h - 1 - x;
          break;
        default: // 8: turned 90 degrees anticlockwise
          sx = w - 1 - y;
          sy = x;
      }
      const from = (sy * w + sx) * 4;
      const to = (y * out.width + x) * 4;
      dst[to] = src[from];
      dst[to + 1] = src[from + 1];
      dst[to + 2] = src[from + 2];
      dst[to + 3] = src[from + 3];
    }
  }
  return out;
}
