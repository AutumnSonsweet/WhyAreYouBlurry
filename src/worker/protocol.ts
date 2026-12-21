// Messages between a page and the Worker that holds a session (worker/serve.ts).
//
// Every request but `cancel` carries an id of the caller's choosing; the replies to it carry the
// same id. Requests run one at a time, in the order they arrive. Large arrays travel as
// transferred ArrayBuffers, in both directions.

import type { EditDoc } from '../edit/document.ts';
import type {
  EncodeResult,
  OpenFailure,
  RateMap,
  RegionTable,
  SessionOptions,
} from '../session.ts';
import type { Step } from '../steps.ts';

export type Request =
  /**
   * Open a session on an upright, opaque picture (see input/load.ts). The session open before is
   * dropped first, even if this one fails or is cancelled. `pixels` is RGBA, width * height * 4
   * bytes; transfer it.
   */
  | {
      type: 'open';
      id: number;
      width: number;
      height: number;
      pixels: ArrayBuffer;
      options: SessionOptions;
    }
  /** Encode a document within the session's limit. */
  | { type: 'encode'; id: number; doc: EditDoc }
  /**
   * Encode a document for a file to hand out: first make sure that what its covers hide is not in
   * it, and encode the whole picture again if it is.
   */
  | { type: 'export'; id: number; doc: EditDoc }
  /** The region table and the rate map of the last encode. */
  | { type: 'inspect'; id: number }
  /** The pixels a decoder shows for the last encode. */
  | { type: 'preview'; id: number }
  /**
   * Stop request `target`: one that waits is dropped, one that runs stops after its current step.
   * Either way `target` gets `cancelled` and nothing else. A target that has finished or is not
   * known is ignored.
   */
  | { type: 'cancel'; target: number };

export type Reply =
  /** Request `id` has done one more step; `steps` counts them. */
  | { type: 'progress'; id: number; step: Step; steps: number }
  | { type: 'opened'; id: number; result: OpenReply }
  /** `result.bytes`, when there are any, arrives in a transferred buffer of its own. */
  | { type: 'encoded'; id: number; result: EncodeResult }
  /** `again`: the whole picture was encoded again, and the result before does not hold. */
  | { type: 'exported'; id: number; result: EncodeResult; again: boolean }
  | { type: 'inspected'; id: number; table: RegionTable; map: RateMap }
  /** RGBA, width * height * 4 bytes, transferred. */
  | { type: 'preview'; id: number; width: number; height: number; pixels: ArrayBuffer }
  | { type: 'cancelled'; id: number }
  /** A request the worker cannot carry out: a malformed message (id -1 when it has none), a
   *  document that is not valid, `encode` or `export` with no session open, an `export` in which
   *  what a cover hides stays in the file, `inspect` or `preview` with no
   *  result (none yet, or the last encode was cancelled). */
  | { type: 'failed'; id: number; message: string };

/** What openSession() gives, without the session, which stays in the worker. */
export type OpenReply =
  { ok: true; width: number; height: number; first: EncodeResult & { ok: true } } | OpenFailure;
