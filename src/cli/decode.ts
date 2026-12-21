// Pixel decoders for Node: the command line and the tests. A browser build decodes with the
// platform instead; nothing under src/ outside cli/ imports this.

import { readFileSync } from 'node:fs';
import decodeWithMozjpeg, { init as initMozjpegDecoder } from '@jsquash/jpeg/decode.js';
import { PNG } from 'pngjs';
import type { RgbaImage } from '../image.ts';
import type { Decoders } from '../input/load.ts';

// Node has WebAssembly; the project's type libraries, kept free of browser globals, do not say so.
declare const WebAssembly: { compile(bytes: Uint8Array): Promise<object> };

let compiled: Promise<object> | null = null;
let decoderReady: Promise<void> | null = null;
/** What libjpeg printed during the current decode: warnings, then its reason if it gives up. */
let messages: string[] = [];

/**
 * Decode a JPEG with libjpeg-turbo (the mozjpeg build) as stored: EXIF orientation is not applied.
 * Throws an Error with libjpeg's own reason when the file cannot be decoded; libjpeg prints nothing.
 */
export async function decodeJpeg(bytes: Uint8Array): Promise<RgbaImage> {
  compiled ??= WebAssembly.compile(
    readFileSync(
      new URL('../../node_modules/@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm', import.meta.url),
    ),
  );
  decoderReady ??= (async () => {
    // The package's typings only declare the options argument; it also takes a compiled module.
    const init = initMozjpegDecoder as unknown as (
      module: object,
      options: object,
    ) => Promise<void>;
    await init(await compiled, {
      print: () => {},
      printErr: (text: string) => messages.push(text),
    });
  })();
  await decoderReady;
  messages = [];
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  try {
    const decoded = await decodeWithMozjpeg(copy as ArrayBuffer, { preserveOrientation: false });
    return { width: decoded.width, height: decoded.height, data: decoded.data };
  } catch (error) {
    // libjpeg ends the wasm program when it gives up; the next file needs a fresh one.
    decoderReady = null;
    const reason = messages.at(-1) ?? (error instanceof Error ? error.message : 'decoding failed');
    throw new Error(reason);
  }
}

export function decodePng(bytes: Uint8Array): RgbaImage {
  const png = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  return {
    width: png.width,
    height: png.height,
    data: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length),
  };
}

/** Encode as PNG: RGB, or RGBA when any pixel is not opaque. */
export function encodePng(image: RgbaImage): Uint8Array {
  const png = new PNG({ width: image.width, height: image.height });
  png.data = Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength);
  let opaque = true;
  for (let p = 3; opaque && p < image.data.length; p += 4) opaque = image.data[p] === 255;
  return PNG.sync.write(png, { colorType: opaque ? 2 : 6, inputHasAlpha: true });
}

export const nodeDecoders: Decoders = {
  png: async (bytes) => decodePng(bytes),
  jpeg: decodeJpeg,
};
