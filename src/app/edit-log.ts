// Undo and redo on the page. One step is what one action did (a stroke is two edits: the eraser
// pass and the paint), so one Ctrl+Z takes back one action. The documents along the way are kept,
// which keeps unchanged regions the same objects from step to step.

import { applyEdit, type Edit, type EditDoc, EMPTY_DOC, parseEdit } from '../edit/document.ts';

/** Most steps kept; the oldest are folded into the starting document. */
export const MAX_STEPS = 200;

export interface EditLogJson {
  /** The document the first step starts from. */
  base: Edit[];
  steps: Edit[][];
  at: number;
}

export class EditLog {
  /** Edits that made the starting document: steps that fell off the front. */
  private base: Edit[] = [];
  private steps: Edit[][] = [];
  /** docs[i]: the document after i steps. */
  private docs: EditDoc[] = [EMPTY_DOC];
  private at = 0;

  get doc(): EditDoc {
    return this.docs[this.at];
  }

  get canUndo(): boolean {
    return this.at > 0;
  }

  get canRedo(): boolean {
    return this.at < this.steps.length;
  }

  /** Applies one action. Returns false, and records nothing, when it changes nothing. */
  push(edits: readonly Edit[]): boolean {
    const doc = edits.reduce(applyEdit, this.doc);
    if (doc === this.doc) return false;
    this.steps.length = this.at;
    this.docs.length = this.at + 1;
    this.steps.push([...edits]);
    this.docs.push(doc);
    this.at++;
    if (this.steps.length > MAX_STEPS) {
      const first = this.steps.shift() as Edit[];
      this.base.push(...first);
      this.docs.shift();
      this.at--;
    }
    return true;
  }

  undo(): boolean {
    if (!this.canUndo) return false;
    this.at--;
    return true;
  }

  redo(): boolean {
    if (!this.canRedo) return false;
    this.at++;
    return true;
  }

  /** Undoes or redoes to `doc`; false, with nothing changed, if it is neither way. */
  goTo(doc: EditDoc): boolean {
    const i = this.docs.indexOf(doc);
    if (i < 0) return false;
    this.at = i;
    return true;
  }

  toJSON(): EditLogJson {
    return { base: [...this.base], steps: this.steps.map((s) => [...s]), at: this.at };
  }

  /** Rebuilds a log from toJSON(), after a trip through storage. Throws TypeError if malformed. */
  static fromJSON(json: unknown): EditLog {
    const { base, steps, at } = (json ?? {}) as Partial<Record<keyof EditLogJson, unknown>>;
    if (!Array.isArray(base) || !Array.isArray(steps))
      throw new TypeError('edit log: base and steps must be arrays');
    if (!Number.isInteger(at) || (at as number) < 0 || (at as number) > steps.length)
      throw new TypeError('edit log: at is out of range');
    const log = new EditLog();
    log.base = base.map(parseEdit);
    log.steps = steps.map((step) => {
      if (!Array.isArray(step)) throw new TypeError('edit log: a step must be an array');
      return step.map(parseEdit);
    });
    let doc = log.base.reduce(applyEdit, EMPTY_DOC);
    log.docs = [doc];
    for (const step of log.steps) {
      doc = step.reduce(applyEdit, doc);
      log.docs.push(doc);
    }
    log.at = at as number;
    return log;
  }
}
