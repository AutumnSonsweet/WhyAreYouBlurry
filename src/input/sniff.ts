// What a file is, read from its bytes. Extensions are never consulted.

export type ImageFormat = 'png' | 'jpeg';
/** Formats recognised only to say so by name. */
export type OtherFormat = 'gif' | 'webp' | 'bmp' | 'tiff' | 'heic' | 'avif' | 'svg' | 'pdf';

const ascii = (bytes: Uint8Array, offset: number, text: string): boolean => {
  if (offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i++) if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  return true;
};

const PNG_SIGNATURE = '\x89PNG\r\n\x1a\n';

export function sniff(bytes: Uint8Array): ImageFormat | OtherFormat | null {
  if (ascii(bytes, 0, PNG_SIGNATURE)) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'jpeg';
  if (ascii(bytes, 0, 'GIF8')) return 'gif';
  if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP')) return 'webp';
  if (ascii(bytes, 0, 'BM')) return 'bmp';
  if (ascii(bytes, 0, 'II*\0') || ascii(bytes, 0, 'MM\0*')) return 'tiff';
  const brands = heifBrands(bytes);
  // AVIF and HEIC are kinds of HEIF. A file may name HEIF itself (mif1, msf1) as what it mainly
  // is; which of the two it holds is then in the list after that.
  if (brands.some((brand) => brand === 'avif' || brand === 'avis')) return 'avif';
  const heic = ['heic', 'heix', 'hevc', 'heim', 'heis', 'mif1', 'msf1'];
  if (heic.includes(brands[0])) return 'heic';
  if (ascii(bytes, 0, '%PDF')) return 'pdf';
  const head = String.fromCharCode(...bytes.subarray(0, 256)).trimStart();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'svg';
  return null;
}

/** The main brand of a HEIF file and the compatible ones after it; none for other files. */
function heifBrands(bytes: Uint8Array): string[] {
  if (!ascii(bytes, 4, 'ftyp')) return [];
  const brands: string[] = [];
  const end = Math.min(bytes.length, u32(bytes, 0));
  for (let p = 8; p + 4 <= Math.max(end, 12) && p + 4 <= bytes.length; p += 4) {
    // The minor version stands between the main brand and the others.
    if (p !== 12) brands.push(String.fromCharCode(...bytes.subarray(p, p + 4)));
  }
  return brands;
}

export interface HeaderSize {
  width: number;
  height: number;
}

const u16 = (bytes: Uint8Array, p: number): number => (bytes[p] << 8) | bytes[p + 1];
const u32 = (bytes: Uint8Array, p: number): number => u16(bytes, p) * 65536 + u16(bytes, p + 2);

/** Pixel size from the header alone, before anything is decoded; null if the header is cut short. */
export function headerSize(bytes: Uint8Array, format: ImageFormat): HeaderSize | null {
  if (format === 'png') {
    if (bytes.length < 24 || !ascii(bytes, 12, 'IHDR')) return null;
    return { width: u32(bytes, 16), height: u32(bytes, 20) };
  }
  const frame = findJpegSegment(bytes, (marker) => isFrameMarker(marker));
  if (!frame || frame.length < 5) return null;
  return { height: u16(bytes, frame.start + 1), width: u16(bytes, frame.start + 3) };
}

/** Colour components of a JPEG frame (1 grey, 3 YCbCr or RGB, 4 CMYK or YCCK); null if cut short. */
export function jpegComponents(bytes: Uint8Array): number | null {
  const frame = findJpegSegment(bytes, (marker) => isFrameMarker(marker));
  return frame && frame.length >= 6 ? bytes[frame.start + 5] : null;
}

/** A stretch of a file. */
export interface Span {
  start: number;
  length: number;
}

/** The data of the first chunk of a PNG called `name`; null if there is none that is whole. */
export function pngChunk(bytes: Uint8Array, name: string): Span | null {
  for (let p = 8; p + 12 <= bytes.length; ) {
    const length = u32(bytes, p);
    if (p + 12 + length > bytes.length) return null;
    if (ascii(bytes, p + 4, name)) return { start: p + 8, length };
    p += 12 + length;
  }
  return null;
}

/** The data of the first chunk of a WebP called `name`; null if there is none that is whole. */
export function webpChunk(bytes: Uint8Array, name: string): Span | null {
  for (let p = 12; p + 8 <= bytes.length; ) {
    const length = le32(bytes, p + 4);
    if (p + 8 + length > bytes.length) return null;
    if (ascii(bytes, p, name)) return { start: p + 8, length };
    p += 8 + length + (length & 1);
  }
  return null;
}

const isFrameMarker = (marker: number): boolean =>
  marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

const START_OF_SCAN = 0xda;
const END_OF_IMAGE = 0xd9;

/**
 * Whether the file reaches its end marker. A file cut short in transfer still decodes, to a
 * picture that is grey from some row on; better to say so than to compress that.
 */
export function isComplete(bytes: Uint8Array, format: ImageFormat): boolean {
  if (format === 'png') {
    for (let p = bytes.length - 8; p >= 8; p--) if (ascii(bytes, p, 'IEND')) return true;
    return false;
  }
  // Only after the first scan header: an EXIF thumbnail before it has an end marker of its own.
  const scan = findJpegSegment(bytes, (marker) => marker === START_OF_SCAN);
  if (!scan) return false;
  for (let p = bytes.length - 2; p >= scan.start + scan.length; p--) {
    if (bytes[p] === 0xff && bytes[p + 1] === END_OF_IMAGE) return true;
  }
  return false;
}

/**
 * Walk the marker segments of a JPEG up to and including the header of the first scan, and return
 * the payload of the first one `wanted` accepts: `start` is the offset just after the two length
 * bytes.
 */
export function findJpegSegment(
  bytes: Uint8Array,
  wanted: (marker: number, start: number, length: number) => boolean,
): Span | null {
  let p = 2;
  while (p + 4 <= bytes.length) {
    if (bytes[p] !== 0xff) return null;
    const marker = bytes[p + 1];
    if (marker === 0xff) {
      p++; // fill byte
      continue;
    }
    if (marker === END_OF_IMAGE) return null;
    const size = u16(bytes, p + 2);
    if (size < 2 || p + 2 + size > bytes.length) return null;
    if (wanted(marker, p + 4, size - 2)) return { start: p + 4, length: size - 2 };
    if (marker === START_OF_SCAN) return null; // entropy-coded data follows, not segments
    p += 2 + size;
  }
  return null;
}

const le16 = (bytes: Uint8Array, p: number): number => bytes[p] | (bytes[p + 1] << 8);
const le24 = (bytes: Uint8Array, p: number): number => le16(bytes, p) + bytes[p + 2] * 65536;
const le32 = (bytes: Uint8Array, p: number): number => le24(bytes, p) + bytes[p + 3] * 16777216;

/**
 * Pixel size from the header of a GIF, WebP or BMP, before anything is decoded; null for other
 * formats or a header cut short. Lets a page refuse a huge picture before a decoder takes it.
 */
export function otherHeaderSize(bytes: Uint8Array, format: OtherFormat): HeaderSize | null {
  switch (format) {
    case 'gif':
      return bytes.length < 10 ? null : { width: le16(bytes, 6), height: le16(bytes, 8) };
    case 'bmp': {
      if (bytes.length < 26) return null;
      const height = le32(bytes, 22);
      // Negative: rows stored top-down.
      return { width: le32(bytes, 18), height: height > 0x7fffffff ? 2 ** 32 - height : height };
    }
    case 'webp': {
      if (bytes.length < 30) return null;
      if (ascii(bytes, 12, 'VP8X'))
        return { width: le24(bytes, 24) + 1, height: le24(bytes, 27) + 1 };
      if (
        ascii(bytes, 12, 'VP8 ') &&
        bytes[23] === 0x9d &&
        bytes[24] === 0x01 &&
        bytes[25] === 0x2a
      )
        return { width: le16(bytes, 26) & 0x3fff, height: le16(bytes, 28) & 0x3fff };
      if (ascii(bytes, 12, 'VP8L') && bytes[20] === 0x2f) {
        const bits = le32(bytes, 21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
      }
      return null;
    }
    default:
      return null;
  }
}

/** Whether the file holds more than one frame: an animated GIF, WebP, PNG (APNG) or AVIF. */
export function isAnimated(bytes: Uint8Array, format: ImageFormat | OtherFormat): boolean {
  switch (format) {
    case 'png':
      // An APNG says so in an acTL chunk before its first IDAT.
      for (let p = 8; p + 8 <= bytes.length; ) {
        if (ascii(bytes, p + 4, 'acTL')) return true;
        if (ascii(bytes, p + 4, 'IDAT')) return false;
        p += 12 + u32(bytes, p);
      }
      return false;
    case 'webp':
      return ascii(bytes, 12, 'VP8X') && bytes.length > 20 && (bytes[20] & 0x02) !== 0;
    case 'avif':
      return ascii(bytes, 8, 'avis') || ascii(bytes, 8, 'msf1');
    case 'gif':
      return gifFrames(bytes) > 1;
    default:
      return false;
  }
}

/** Frames in a GIF, counting up to 2. */
function gifFrames(bytes: Uint8Array): number {
  if (bytes.length < 13) return 0;
  // Header and logical screen descriptor, then the global colour table if there is one.
  let p = 13;
  if (bytes[10] & 0x80) p += 3 * 2 ** ((bytes[10] & 7) + 1);
  const skipBlocks = () => {
    while (p < bytes.length && bytes[p] !== 0) p += bytes[p] + 1;
    p++;
  };
  let frames = 0;
  while (p < bytes.length && frames < 2) {
    const kind = bytes[p];
    if (kind === 0x2c) {
      frames++;
      if (p + 10 > bytes.length) break;
      const packed = bytes[p + 9];
      p += 10;
      if (packed & 0x80) p += 3 * 2 ** ((packed & 7) + 1);
      p++; // LZW minimum code size
      skipBlocks();
    } else if (kind === 0x21) {
      p += 2;
      skipBlocks();
    } else break; // 0x3b, the trailer, or something unexpected
  }
  return frames;
}
