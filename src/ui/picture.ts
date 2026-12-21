// The picture that is open, with everything that belongs to it and to no other. Opening another
// picture makes another OpenPicture, so nothing has to be put back one by one. What comes back
// later (a subject, a decoded result) must check that page.picture is still the one it was for.

import { EditLog } from '../app/edit-log.ts';
import { Labels } from '../app/labels.ts';
import { firstSize, type SessionOptions, type Size } from '../session.ts';
import type { Done, Failed, Loaded } from './engine.ts';

/** A JPEG for the canvas. */
export interface Shown {
  bitmap: ImageBitmap;
  width: number;
}

export class OpenPicture {
  readonly name: string;
  readonly file: Blob;
  readonly width: number;
  readonly height: number;
  /** The picture as opened. */
  readonly display: ImageBitmap;
  readonly log: EditLog;
  readonly labels: Labels;
  size: SessionOptions['size'];
  /** The region picked in the table: its id, '' for the unmarked part, null for none. */
  highlight: string | null = null;
  viewing: 'result' | 'original' | 'plain' = 'result';
  /**
   * The last answer of the engine. It stays, faded, while the next one is computed; `want` says
   * what it is for.
   */
  last: Done | Failed | null = null;
  /** The last result that came with what each region takes. */
  detailed: Done | null = null;
  /** The last result or preview, on the canvas. */
  shown: Shown | null = null;
  /** Plain compression at the same size and limit; decoded when first looked at. */
  plain: { bytes: Uint8Array; width: number; bitmap: ImageBitmap | null } | null = null;
  /** Export as soon as the computation under way is done. */
  exportWhenDone = false;
  private turn = 0;

  constructor(
    file: Blob,
    name: string,
    loaded: Loaded,
    restore?: { log: EditLog; size: SessionOptions['size'] },
  ) {
    this.file = file;
    this.name = name;
    this.width = loaded.width;
    this.height = loaded.height;
    this.display = loaded.display;
    this.log = restore?.log ?? new EditLog();
    this.size = restore?.size ?? 'auto';
    this.labels = new Labels(loaded);
  }

  /** The last answer, if it is a file. */
  get done(): Done | null {
    return this.last?.at === 'done' ? this.last : null;
  }

  /** The size of the output, or the one it is most likely to have, as far as is known now. */
  outputSize(budget: number): Size {
    if (typeof this.size === 'object') return this.size;
    return this.done?.result ?? firstSize(this, budget);
  }

  /** Brings the labels to the marks. */
  updateLabels(budget: number): void {
    const { log, labels, highlight } = this;
    labels.update(log.doc, this.outputSize(budget));
    if (highlight && !log.doc.regions.some((r) => r.id === highlight)) this.highlight = null;
  }

  /** Decodes a result for the canvas; false if another one has come meanwhile. */
  async show(bytes: Uint8Array, width: number): Promise<boolean> {
    const turn = ++this.turn;
    // A file the browser cannot decode would be a bug of the encoder; the source shows instead.
    const bitmap = await decodeJpeg(bytes);
    if (turn !== this.turn) {
      bitmap?.close();
      return false;
    }
    this.shown?.bitmap.close();
    this.shown = bitmap && { bitmap, width };
    return true;
  }

  /** Takes the result off the canvas, and any that is being decoded. */
  showNothing(): void {
    this.turn++;
    this.shown?.bitmap.close();
    this.shown = null;
  }

  setPlain(bytes: Uint8Array, width: number): void {
    this.plain?.bitmap?.close();
    this.plain = { bytes, width, bitmap: null };
  }

  /** Frees the bitmaps, when another picture takes the place of this one. */
  dispose(): void {
    this.showNothing();
    this.plain?.bitmap?.close();
    this.plain = null;
    this.display.close();
  }
}

export async function decodeJpeg(bytes: Uint8Array): Promise<ImageBitmap | null> {
  try {
    return await createImageBitmap(
      new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' }),
    );
  } catch {
    return null;
  }
}
