import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import { fitToBudget, newFitState } from '../src/budget/fit.ts';
import { encodePng, nodeDecoders } from '../src/cli/decode.ts';
import { createImage, type RgbaImage } from '../src/image.ts';
import {
  applyOrientation,
  type Orientation,
  orientationOf,
  withoutOrientation,
} from '../src/input/exif.ts';
import { loadImage } from '../src/input/load.ts';
import { headerSize, isAnimated, isComplete, otherHeaderSize, sniff } from '../src/input/sniff.ts';
import { JpegCodec } from '../src/jpeg/codec.ts';
import { flatJpeg, solid, syntheticPhoto } from './helpers.ts';

function jpegOf(image: RgbaImage, budget = 100_000): Uint8Array {
  const result = fitToBudget(new JpegCodec(image, { subsampling: '444' }), budget, newFitState());
  if (!result.ok) throw new Error(result.reason);
  return result.encoded.bytes;
}

/** Insert an EXIF block with the given orientation after the SOI marker. */
function withOrientation(jpeg: Uint8Array, orientation: number, littleEndian = true): Uint8Array {
  const tiff = littleEndian
    ? [
        0x49,
        0x49,
        42,
        0,
        8,
        0,
        0,
        0,
        1,
        0,
        0x12,
        0x01,
        3,
        0,
        1,
        0,
        0,
        0,
        orientation,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
      ]
    : [
        0x4d,
        0x4d,
        0,
        42,
        0,
        0,
        0,
        8,
        0,
        1,
        0x01,
        0x12,
        0,
        3,
        0,
        0,
        0,
        1,
        0,
        orientation,
        0,
        0,
        0,
        0,
        0,
        0,
      ];
  const payload = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
  const segment = [0xff, 0xe1, (payload.length + 2) >> 8, (payload.length + 2) & 255, ...payload];
  return Uint8Array.from([...jpeg.subarray(0, 2), ...segment, ...jpeg.subarray(2)]);
}

/** A 2x3 image with a different colour in every pixel. */
function numbered(): RgbaImage {
  const image = createImage(2, 3);
  for (let i = 0; i < 6; i++) image.data.set([i * 40, 255 - i * 40, i, 255], i * 4);
  return image;
}
const order = (image: RgbaImage) =>
  Array.from({ length: image.width * image.height }, (_, i) => image.data[i * 4] / 40);

describe('sniff', () => {
  const head = (text: string) => Uint8Array.from(text, (ch) => ch.charCodeAt(0));

  it('recognises formats by content', () => {
    expect(sniff(encodePng(solid(2, 2, [1, 2, 3])))).toBe('png');
    expect(sniff(jpegOf(solid(8, 8, [1, 2, 3])))).toBe('jpeg');
    expect(sniff(head('GIF89a......'))).toBe('gif');
    expect(sniff(head('RIFF\0\0\0\0WEBPVP8 '))).toBe('webp');
    expect(sniff(head('BM......'))).toBe('bmp');
    expect(sniff(head('\0\0\0\x18ftypheic\0\0\0\0'))).toBe('heic');
    expect(sniff(head('\0\0\0\x1cftypavif\0\0\0\0'))).toBe('avif');
    // HEIF as the main brand: which kind is in the list of compatible ones.
    expect(sniff(head('\0\0\0\x1cftypmif1\0\0\0\0mif1avifmiaf'))).toBe('avif');
    expect(sniff(head('\0\0\0\x18ftypmif1\0\0\0\0mif1heic'))).toBe('heic');
    // Past the end of the list is something else.
    expect(sniff(head('\0\0\0\x14ftypmif1\0\0\0\0mif1avif'))).toBe('heic');
    expect(sniff(head('II*\0....'))).toBe('tiff');
    expect(sniff(head('%PDF-1.7'))).toBe('pdf');
    expect(sniff(head('  <?xml version="1.0"?><svg xmlns="x">'))).toBe('svg');
    expect(sniff(head('hello, this is a text file'))).toBe(null);
    expect(sniff(new Uint8Array(0))).toBe(null);
    expect(sniff(Uint8Array.from([0xff]))).toBe(null);
  });

  it('reads sizes from headers', () => {
    expect(headerSize(encodePng(solid(31, 7, [0, 0, 0])), 'png')).toEqual({ width: 31, height: 7 });
    const jpeg = jpegOf(solid(31, 7, [0, 0, 0]));
    expect(headerSize(jpeg, 'jpeg')).toEqual({ width: 31, height: 7 });
    expect(headerSize(withOrientation(jpeg, 6), 'jpeg')).toEqual({ width: 31, height: 7 });
    expect(headerSize(jpeg.subarray(0, 30), 'jpeg')).toBe(null);
    expect(headerSize(encodePng(solid(3, 3, [0, 0, 0])).subarray(0, 20), 'png')).toBe(null);
  });

  // Headers of formats only a browser decodes, built by hand.
  const le = (value: number, bytes: number) =>
    Array.from({ length: bytes }, (_, i) => Math.floor(value / 256 ** i) % 256);
  const gif = (frames: number) => {
    const frame = [0x2c, ...le(0, 8), 0x00, 0x02, 0x01, 0x00, 0x00];
    return Uint8Array.from([
      ...head('GIF89a'),
      ...le(320, 2),
      ...le(200, 2),
      0x80, // a global colour table of 2 entries follows
      0,
      0,
      ...le(0, 6),
      ...[0x21, 0xf9, 0x04, 0, 0, 0, 0, 0x00],
      ...Array.from({ length: frames }, () => frame).flat(),
      0x3b,
    ]);
  };
  const webp = (flags: number) =>
    Uint8Array.from([
      ...head('RIFF'),
      ...le(22, 4),
      ...head('WEBPVP8X'),
      ...le(10, 4),
      flags,
      0,
      0,
      0,
      ...le(4095, 3),
      ...le(2999, 3),
    ]);

  it('reads sizes from the headers of formats only a browser decodes', () => {
    expect(otherHeaderSize(gif(1), 'gif')).toEqual({ width: 320, height: 200 });
    expect(otherHeaderSize(webp(0), 'webp')).toEqual({ width: 4096, height: 3000 });
    const bmp = new Uint8Array(30);
    bmp.set(head('BM'));
    bmp.set(le(640, 4), 18);
    bmp.set(le(2 ** 32 - 480, 4), 22); // rows stored top-down
    expect(otherHeaderSize(bmp, 'bmp')).toEqual({ width: 640, height: 480 });
    expect(otherHeaderSize(gif(1).subarray(0, 8), 'gif')).toBe(null);
    expect(otherHeaderSize(head('\0\0\0\x1cftypavif'), 'avif')).toBe(null);
  });

  it('tells animations from still pictures', () => {
    expect(isAnimated(gif(1), 'gif')).toBe(false);
    expect(isAnimated(gif(2), 'gif')).toBe(true);
    expect(isAnimated(webp(0x02), 'webp')).toBe(true);
    expect(isAnimated(webp(0x10), 'webp')).toBe(false);
    expect(isAnimated(head('\0\0\0\x1cftypavis\0\0\0\0'), 'avif')).toBe(true);
    expect(isAnimated(head('\0\0\0\x1cftypavif\0\0\0\0'), 'avif')).toBe(false);
    const png = encodePng(solid(4, 4, [1, 2, 3]));
    expect(isAnimated(png, 'png')).toBe(false);
    // An acTL chunk right after IHDR (8 + 25 bytes): an APNG.
    const actl = [...le(0, 3), 8, ...head('acTL'), ...le(2, 4), ...le(0, 4), ...le(0, 4)];
    const apng = Uint8Array.from([...png.subarray(0, 33), ...actl, ...png.subarray(33)]);
    expect(isAnimated(apng, 'png')).toBe(true);
    expect(isAnimated(jpegOf(solid(8, 8, [1, 2, 3])), 'jpeg')).toBe(false);
  });
});

describe('orientation', () => {
  it('reads the EXIF orientation in either byte order, and 1 when there is none', () => {
    const jpeg = jpegOf(solid(8, 8, [9, 9, 9]));
    expect(orientationOf(jpeg, 'jpeg')).toBe(1);
    for (let o = 1; o <= 8; o++) {
      expect(orientationOf(withOrientation(jpeg, o), 'jpeg')).toBe(o);
      expect(orientationOf(withOrientation(jpeg, o, false), 'jpeg')).toBe(o);
    }
    expect(orientationOf(withOrientation(jpeg, 9), 'jpeg')).toBe(1);
    expect(orientationOf(withOrientation(jpeg, 6).subarray(0, 20), 'jpeg')).toBe(1);
  });

  it('takes the orientation out of a copy, for decoders that would turn the picture', () => {
    const jpeg = jpegOf(solid(8, 8, [9, 9, 9]));
    expect(withoutOrientation(jpeg, 'jpeg')).toBe(jpeg);
    for (const little of [true, false]) {
      const turned = withOrientation(jpeg, 6, little);
      const plain = withoutOrientation(turned, 'jpeg');
      expect(orientationOf(plain, 'jpeg')).toBe(1);
      expect(orientationOf(turned, 'jpeg')).toBe(6);
      expect(plain.length).toBe(turned.length);
      expect(plain.filter((b, i) => b !== turned[i])).toHaveLength(1);
    }
  });

  it('reads it and takes it out of a PNG and a WebP as well', async () => {
    // The EXIF block of a JPEG made above, without the six bytes JPEG puts before it.
    const jpeg = withOrientation(jpegOf(solid(8, 8, [9, 9, 9])), 6);
    const start = 2 + 4 + 6;
    const exif = jpeg.subarray(start, 2 + 2 + ((jpeg[4] << 8) | jpeg[5]));
    const le = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
    const name = (s: string) => Array.from(s, (c) => c.charCodeAt(0));

    const png = encodePng(syntheticPhoto(6, 4, 3));
    const chunk = [...le(exif.length).reverse(), ...name('eXIf'), ...exif, 0, 0, 0, 0];
    const turned = Uint8Array.from([...png.subarray(0, 33), ...chunk, ...png.subarray(33)]);
    expect(orientationOf(png, 'png')).toBe(1);
    expect(withoutOrientation(png, 'png')).toBe(png);
    expect(orientationOf(turned, 'png')).toBe(6);
    expect(Buffer.from(withoutOrientation(turned, 'png'))).toEqual(png);
    const loaded = await loadImage(turned, nodeDecoders);
    expect(loaded).toMatchObject({ ok: true, orientation: 6, image: { width: 4, height: 6 } });

    for (const before of ['', 'Exif\0\0']) {
      const data = [...name(before), ...exif];
      const chunks = [
        ...[...name('VP8X'), ...le(10), ...new Array(10).fill(0)],
        ...[...name('VP8 '), ...le(3), 1, 2, 3, 0], // an odd length: one byte of padding
        ...[...name('EXIF'), ...le(data.length), ...data],
      ];
      const webp = Uint8Array.from([
        ...[...name('RIFF'), ...le(4 + chunks.length), ...name('WEBP')],
        ...chunks,
      ]);
      expect(orientationOf(webp, 'webp')).toBe(6);
      const plain = withoutOrientation(webp, 'webp');
      expect(orientationOf(plain, 'webp')).toBe(1);
      expect(plain.length).toBe(webp.length);
      expect(orientationOf(webp.subarray(0, webp.length - 4), 'webp')).toBe(1);
    }
  });

  // Stored pixels 0 1 / 2 3 / 4 5 (2 wide, 3 high), and how each orientation displays them.
  it.each([
    [1, 2, [0, 1, 2, 3, 4, 5]],
    [2, 2, [1, 0, 3, 2, 5, 4]],
    [3, 2, [5, 4, 3, 2, 1, 0]],
    [4, 2, [4, 5, 2, 3, 0, 1]],
    [5, 3, [0, 2, 4, 1, 3, 5]],
    [6, 3, [4, 2, 0, 5, 3, 1]],
    [7, 3, [5, 3, 1, 4, 2, 0]],
    [8, 3, [1, 3, 5, 0, 2, 4]],
  ])('turns pixels for orientation %d', (orientation, width, expected) => {
    const turned = applyOrientation(numbered(), orientation as Orientation);
    expect(turned.width).toBe(width);
    expect(order(turned)).toEqual(expected);
  });
});

describe('loadImage', () => {
  const load = (bytes: Uint8Array, maxPixels?: number) => loadImage(bytes, nodeDecoders, maxPixels);

  it('loads a PNG and a JPEG whatever they are called', async () => {
    const image = syntheticPhoto(40, 24, 3);
    const png = await load(encodePng(image));
    expect(png).toMatchObject({ ok: true, format: 'png', orientation: 1, hadAlpha: false });
    if (png.ok) expect(png.image.data).toEqual(new Uint8ClampedArray(image.data));
    const jpeg = await load(jpegOf(image));
    expect(jpeg).toMatchObject({ ok: true, format: 'jpeg', image: { width: 40, height: 24 } });
  });

  it('turns a phone photo upright', async () => {
    const image = syntheticPhoto(48, 16, 4);
    const upright = await load(jpegOf(image));
    const turned = await load(withOrientation(jpegOf(image), 6));
    if (!upright.ok || !turned.ok) throw new Error('load failed');
    expect(turned.orientation).toBe(6);
    expect([turned.image.width, turned.image.height]).toEqual([16, 48]);
    expect(turned.image.data).toEqual(applyOrientation(upright.image, 6).data);
  });

  it('puts transparency on white', async () => {
    const image = createImage(3, 1);
    image.data.set([200, 100, 0, 255, 200, 100, 0, 0, 200, 100, 0, 128]);
    const loaded = await load(encodePng(image));
    if (!loaded.ok) throw new Error('load failed');
    expect(loaded.hadAlpha).toBe(true);
    expect([...loaded.image.data]).toEqual([
      200, 100, 0, 255, 255, 255, 255, 255, 227, 177, 127, 255,
    ]);
  });

  it('reads a greyscale PNG', async () => {
    const grey = new PNG({
      width: 4,
      height: 4,
      colorType: 0,
      inputColorType: 0,
      inputHasAlpha: false,
    });
    grey.data = Buffer.alloc(16, 77);
    const loaded = await load(
      PNG.sync.write(grey, { colorType: 0, inputColorType: 0, inputHasAlpha: false }),
    );
    if (!loaded.ok) throw new Error(loaded.reason);
    expect([...loaded.image.data.subarray(0, 4)]).toEqual([77, 77, 77, 255]);
  });

  it.each([
    ['an empty file', new Uint8Array(0), { reason: 'empty' }],
    [
      'text',
      Uint8Array.from('not an image at all', (c) => c.charCodeAt(0)),
      { reason: 'not-an-image' },
    ],
    [
      'a GIF',
      Uint8Array.from('GIF89a\x01\0\x01\0', (c) => c.charCodeAt(0)),
      { reason: 'unsupported-format', format: 'gif' },
    ],
  ])('refuses %s', async (_name, bytes, expected) => {
    expect(await load(bytes)).toMatchObject({ ok: false, ...expected });
  });

  it('refuses truncated and damaged files without throwing', async () => {
    const png = encodePng(syntheticPhoto(64, 64, 1));
    expect(await load(png.subarray(0, 20))).toMatchObject({ ok: false, reason: 'bad-header' });
    expect(await load(png.subarray(0, png.length >> 1))).toMatchObject({
      ok: false,
      reason: 'truncated',
      format: 'png',
    });
    const jpeg = jpegOf(syntheticPhoto(64, 64, 1));
    expect(await load(jpeg.subarray(0, 12))).toMatchObject({ ok: false, reason: 'bad-header' });
    expect(await load(jpeg.subarray(0, jpeg.length >> 1))).toMatchObject({
      ok: false,
      reason: 'truncated',
      format: 'jpeg',
    });
    const damaged = jpeg.slice();
    damaged.fill(0, 4, 200); // wipes the tables
    expect((await load(damaged)).ok).toBe(false);
  });

  it('says when the data is damaged, and decodes the next file as usual', async () => {
    const jpeg = jpegOf(syntheticPhoto(64, 64, 1));
    const damaged = jpeg.slice();
    damaged.set([0xff, 0xf9], jpeg.length >> 1); // a marker that cannot be in the coded data
    expect(await load(damaged)).toMatchObject({
      ok: false,
      reason: 'decode-failed',
      format: 'jpeg',
    });
    expect((await load(jpeg)).ok).toBe(true);
    const png = encodePng(syntheticPhoto(64, 64, 1));
    const bad = png.slice();
    bad.fill(7, 60, 90);
    expect(await load(bad)).toMatchObject({ ok: false, reason: 'decode-failed', format: 'png' });
  });

  it('tells a header that says 0 pixels from one cut short', async () => {
    const png = encodePng(solid(4, 4, [9, 9, 9]));
    png.fill(0, 16, 20); // width
    expect(await load(png)).toEqual({ ok: false, reason: 'no-pixels', format: 'png' });
  });

  it('refuses a CMYK JPEG by name', async () => {
    expect(await load(flatJpeg(3))).toMatchObject({ ok: true, format: 'jpeg' });
    expect(await load(flatJpeg(4))).toEqual({ ok: false, reason: 'cmyk' });
  });

  it('tells a cut-off file from one with something after its end', async () => {
    const jpeg = jpegOf(syntheticPhoto(64, 64, 1));
    const png = encodePng(syntheticPhoto(64, 64, 1));
    const trailer = Uint8Array.from('appended by some camera app', (c) => c.charCodeAt(0));
    expect((await load(Uint8Array.from([...jpeg, ...trailer]))).ok).toBe(true);
    expect(isComplete(Uint8Array.from([...png, ...trailer]), 'png')).toBe(true);
    expect(isComplete(jpeg, 'jpeg')).toBe(true);
    expect(isComplete(jpeg.subarray(0, jpeg.length - 2), 'jpeg')).toBe(false);
    expect(isComplete(png.subarray(0, png.length - 12), 'png')).toBe(false);
    // An end marker inside the EXIF block (a thumbnail's) does not count.
    const exif = [0x45, 0x78, 0x69, 0x66, 0, 0, 0xff, 0xd8, 0xff, 0xd9];
    const withThumbnail = Uint8Array.from([
      ...jpeg.subarray(0, 2),
      0xff,
      0xe1,
      0,
      exif.length + 2,
      ...exif,
      ...jpeg.subarray(2, jpeg.length - 2),
    ]);
    expect(isComplete(withThumbnail, 'jpeg')).toBe(false);
    expect(isComplete(Uint8Array.from([...withThumbnail, 0xff, 0xd9]), 'jpeg')).toBe(true);
  });

  it('refuses a side longer than JPEG decoders open', async () => {
    expect(await load(encodePng(solid(65501, 1, [9, 9, 9])))).toMatchObject({
      ok: false,
      reason: 'too-large',
      width: 65501,
    });
    expect((await load(encodePng(solid(1, 65500, [9, 9, 9])))).ok).toBe(true);
  });

  it('refuses images above the pixel limit before decoding them', async () => {
    const png = encodePng(solid(100, 100, [1, 1, 1]));
    const decoders = {
      png: () => Promise.reject(new Error('must not be called')),
      jpeg: () => Promise.reject(new Error('must not be called')),
    };
    expect(await loadImage(png, decoders, 9999)).toEqual({
      ok: false,
      reason: 'too-large',
      width: 100,
      height: 100,
      maxPixels: 9999,
    });
  });
});
