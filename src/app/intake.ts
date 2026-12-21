// What a file dropped on the page is, before a browser decoder gets it: refusals with a one-line
// reason, and notes for what was done to make it usable. Decoding itself is in the worker
// (worker/browser/decode.ts); this part needs no browser.

import { type Orientation, orientationOf, withoutOrientation } from '../input/exif.ts';
import { MAX_SIDE, MAX_SOURCE_PIXELS } from '../input/load.ts';
import {
  type HeaderSize,
  headerSize,
  type ImageFormat,
  isAnimated,
  isComplete,
  jpegComponents,
  type OtherFormat,
  otherHeaderSize,
  sniff,
} from '../input/sniff.ts';

export type Format = ImageFormat | OtherFormat;

/** Decoded at most this many pixels; larger pictures are scaled down while decoding. The output
 *  cannot be larger (session.ts, MAX_OUTPUT_PIXELS). */
export const DECODE_MAX_PIXELS = 16e6;

const NAMES: Record<Format, string> = {
  png: 'PNG',
  jpeg: 'JPEG',
  gif: 'GIF',
  webp: 'WebP',
  bmp: 'BMP',
  tiff: 'TIFF',
  heic: 'HEIC',
  avif: 'AVIF',
  svg: 'SVG',
  pdf: 'PDF',
};

const EXTENSIONS: Record<string, Format> = {
  png: 'png',
  jpg: 'jpeg',
  jpeg: 'jpeg',
  jpe: 'jpeg',
  jfif: 'jpeg',
  gif: 'gif',
  webp: 'webp',
  bmp: 'bmp',
  dib: 'bmp',
  tif: 'tiff',
  tiff: 'tiff',
  heic: 'heic',
  heif: 'heic',
  avif: 'avif',
  svg: 'svg',
  pdf: 'pdf',
};

export const formatName = (format: Format): string => NAMES[format];

export type Intake =
  | { ok: false; message: string }
  | {
      ok: true;
      format: Format;
      /** From the header, before turning; null when the header does not say (AVIF, HEIC, TIFF). */
      size: HeaderSize | null;
      orientation: Orientation;
      /** The bytes to decode: with the EXIF orientation taken out (turn the picture afterwards). */
      bytes: Uint8Array;
      notes: string[];
    };

export function intake(bytes: Uint8Array, name: string): Intake {
  const refuse = (message: string): Intake => ({ ok: false, message });
  if (bytes.length === 0) return refuse('空文件');
  const format = sniff(bytes);
  if (format === null) return refuse('不是图片');
  if (format === 'svg' || format === 'pdf')
    return refuse(`不支持 ${NAMES[format]}，能打开 PNG、JPEG、WebP、AVIF、GIF 和 BMP`);

  const notes: string[] = [];
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase() ?? '';
  const claimed = EXTENSIONS[extension];
  if (claimed && claimed !== format)
    notes.push(`扩展名是 .${extension}，内容是 ${NAMES[format]}，按 ${NAMES[format]} 打开`);

  let size: HeaderSize | null;
  if (format === 'png' || format === 'jpeg') {
    size = headerSize(bytes, format);
    if (!size) return refuse(`${NAMES[format]} 文件头不完整`);
    if (!isComplete(bytes, format)) return refuse(`${NAMES[format]} 文件不完整`);
  } else size = otherHeaderSize(bytes, format);
  if (size) {
    if (size.width < 1 || size.height < 1) return refuse(`${NAMES[format]} 的宽或高是 0`);
    if (
      size.width > MAX_SIDE ||
      size.height > MAX_SIDE ||
      size.width * size.height > MAX_SOURCE_PIXELS
    )
      return refuse(tooLarge(size.width, size.height));
  }
  if (isAnimated(bytes, format)) notes.push('动图只取第一帧');

  return {
    ok: true,
    format,
    size,
    orientation: orientationOf(bytes, format),
    bytes: withoutOrientation(bytes, format),
    notes,
  };
}

export const tooLarge = (width: number, height: number): string =>
  `图太大：${width}×${height}，上限 ${MAX_SOURCE_PIXELS / 1e4}万像素、单边 ${MAX_SIDE}`;

/** Why a browser decoder gave up on a file that intake() let through. */
export function decodeFailure(format: Format, bytes: Uint8Array): string {
  if (format === 'heic' || format === 'tiff' || format === 'avif')
    return `这个浏览器打不开 ${NAMES[format]} 图片，请先转成 JPEG 或 PNG`;
  if (format === 'jpeg' && jpegComponents(bytes) === 4) return '不支持 CMYK 的 JPEG';
  return `${NAMES[format]} 数据损坏，无法解码`;
}

/** The size to decode at: the picture itself, or scaled down to DECODE_MAX_PIXELS. */
export function decodeSize(width: number, height: number): { width: number; height: number } {
  if (width * height <= DECODE_MAX_PIXELS) return { width, height };
  const f = Math.sqrt(DECODE_MAX_PIXELS / (width * height));
  return {
    width: Math.max(1, Math.floor(width * f)),
    height: Math.max(1, Math.floor(height * f)),
  };
}
