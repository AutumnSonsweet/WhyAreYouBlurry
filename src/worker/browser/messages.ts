// What the page says to a session worker on top of worker/protocol.ts: decoding a file there,
// and opening a session on the picture decoded last.

import type { SessionOptions } from '../../session.ts';
import type { Reply, Request } from '../protocol.ts';

export type PageRequest =
  | Request
  /**
   * Decode a file and keep its pixels for open-loaded; if that fails, the pixels and the session
   * from before stay. `proxyPixels`: also send a copy scaled down to about this many pixels when
   * the picture has more than 2.5 times as many; 0 for none.
   */
  | { type: 'load'; id: number; bytes: ArrayBuffer; name: string; proxyPixels: number }
  /** The same with a file the page decoded, where workers cannot read pixels back. */
  | { type: 'load-decoded'; id: number; decoded: DecodedFile; proxyPixels: number }
  /** Open a session on the picture of the last load that worked. */
  | { type: 'open-loaded'; id: number; options: SessionOptions };

export type PageReply = Reply | { type: 'loaded'; id: number; result: LoadReply };

export interface DecodedFile {
  width: number;
  height: number;
  pixels: ArrayBuffer;
  notes: string[];
}

export type LoadReply =
  | { ok: false; message: string }
  | {
      ok: true;
      /** Upright, after any scaling down while decoding. */
      width: number;
      height: number;
      /** One line each: what was done to make the file usable. */
      notes: string[];
      /** The picture as decoded, for the page to draw. */
      display: ImageBitmap;
      proxy: { width: number; height: number; pixels: ArrayBuffer } | null;
    };

/** Pictures above this many pixels get a quick preview from a smaller copy. */
export const PROXY_FROM_PIXELS = 2.5e6;
