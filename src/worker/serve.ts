// The worker side of worker/protocol.ts, for any Worker: the caller wires up the messages.
//
//   // in a browser Worker
//   const handle = serve({ post: (reply, transfer) => self.postMessage(reply, transfer) });
//   self.onmessage = (event) => handle(event.data);
//
// Long requests run step by step (see steps.ts). Between steps the worker lets other messages in
// at least every SLICE_MS, which is how a cancel reaches a running request. With nothing to do,
// it works ahead for the next encode in slices of IDLE_SLICE_MS (Session.prefill()), which the
// next request stops. The session open before the current one is kept when there is room for it
// (KEEP_PIXELS): opening it again, as the page does when a change of limit is cancelled, is then
// immediate.

import { checkDoc, type EditDoc, EMPTY_DOC, type Part, type Region } from '../edit/document.ts';
import { type EncodeResult, KEPT_RESULTS, openSessionSteps, type Session } from '../session.ts';
import type { Steps } from '../steps.ts';
import type { Reply, Request } from './protocol.ts';

export interface Port {
  post(reply: Reply, transfer: ArrayBuffer[]): void;
}

/** Longest stretch of steps run without letting messages in, ms. */
export const SLICE_MS = 50;

/** Longest stretch of work ahead without letting messages in, ms, and MCUs per piece of it. */
export const IDLE_SLICE_MS = 8;
const IDLE_MCUS = 64;

/**
 * Pixels two sessions on the same picture may have between them, the new one counted at the
 * picture's size: up to this, the session open before another is kept. A 12-megapixel picture
 * keeps a small session beside a full-size one, not two full-size ones.
 */
export const KEEP_PIXELS = 16e6;

const STOPPED = Symbol('stopped');

/** A session, the pixels it was opened on, and its options as JSON. */
interface Held {
  session: Session;
  pixels: ArrayBuffer;
  key: string;
}

/** `result` with bytes of its own to transfer: the session keeps its for undo and redo. */
function handOver(result: EncodeResult): { copy: EncodeResult; transfer: ArrayBuffer[] } {
  if (!result.ok) return { copy: result, transfer: [] };
  const bytes = result.bytes.slice();
  return { copy: { ...result, bytes }, transfer: [bytes.buffer] };
}

/** `held` if it is on `pixels` and fits beside a session of `besides` pixels. */
const keepable = (held: Held | null, pixels: ArrayBuffer, besides: number): Held | null =>
  held?.pixels === pixels && held.session.width * held.session.height + besides <= KEEP_PIXELS
    ? held
    : null;

/** Serves requests over `port`; returns the function to hand each incoming message to. */
export function serve(port: Port): (message: Request) => void {
  let current: Held | null = null;
  let kept: Held | null = null;
  /** Whether the current session, taken back up, may still be at a document other than none. */
  let behind = false;
  const regions = new RegionPool();
  const queue: Request[] = [];
  const stopping = new Set<number>();
  let running: number | null = null;
  let busy = false;
  /** Whether a slice of work ahead is due. */
  let aheadDue = false;

  const fail = (id: number, message: string) => port.post({ type: 'failed', id, message }, []);

  async function drive<T>(id: number, steps: Steps<T>): Promise<T | typeof STOPPED> {
    running = id;
    let count = 0;
    let since = performance.now();
    try {
      for (;;) {
        if (stopping.has(id)) {
          steps.return(undefined as T);
          return STOPPED;
        }
        const next = steps.next();
        if (next.done) return next.value;
        port.post({ type: 'progress', id, step: next.value, steps: ++count }, []);
        if (performance.now() - since >= SLICE_MS) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          since = performance.now();
        }
      }
    } finally {
      running = null;
      stopping.delete(id);
    }
  }

  async function run(request: Exclude<Request, { type: 'cancel' }>): Promise<void> {
    const { id } = request;
    switch (request.type) {
      case 'open': {
        const { width, height, pixels, options } = request;
        const leaving = current;
        current = null;
        if (!(pixels instanceof ArrayBuffer) || pixels.byteLength !== width * height * 4)
          return fail(id, 'open: pixels must be width * height * 4 bytes');
        const key = JSON.stringify(options);
        if (kept?.pixels === pixels && kept.key === key) {
          // The session open before: back to it, with nothing to work out again.
          current = kept;
          behind = true;
          const { session } = current;
          kept = keepable(leaving, pixels, session.width * session.height);
          return opened(id, session, session.pristineResult());
        }
        // The session open before is kept if there is room for it beside this one; any other
        // goes, whatever happens to this one.
        kept = keepable(leaving, pixels, width * height) ?? keepable(kept, pixels, width * height);
        const image = { width, height, data: new Uint8ClampedArray(pixels) };
        const result = await drive(id, openSessionSteps(image, options));
        if (result === STOPPED) return port.post({ type: 'cancelled', id }, []);
        if (!result.ok) return port.post({ type: 'opened', id, result }, []);
        current = { session: result.session, pixels, key };
        behind = false;
        return opened(id, result.session, result.first);
      }
      case 'encode': {
        const session = current?.session;
        if (!session) return fail(id, 'encode: no session open');
        checkDoc(request.doc);
        behind = false;
        const result = await drive(id, session.encodeSteps(regions.share(request.doc)));
        if (result === STOPPED) return port.post({ type: 'cancelled', id }, []);
        const { copy, transfer } = handOver(result);
        return port.post({ type: 'encoded', id, result: copy }, transfer);
      }
      case 'export': {
        const session = current?.session;
        if (!session) return fail(id, 'export: no session open');
        checkDoc(request.doc);
        behind = false;
        const checked = await drive(id, session.exportSteps(regions.share(request.doc)));
        if (checked === STOPPED) return port.post({ type: 'cancelled', id }, []);
        const { copy, transfer } = handOver(checked.result);
        return port.post({ type: 'exported', id, result: copy, again: checked.again }, transfer);
      }
      case 'inspect': {
        const session = current?.session;
        if (!session) return fail(id, 'inspect: no session open');
        if (!(await catchUp(id, session))) return port.post({ type: 'cancelled', id }, []);
        const table = session.regionTable();
        const map = session.rateMap();
        return port.post({ type: 'inspected', id, table, map }, [
          map.bitsPerPixel.buffer as ArrayBuffer,
        ]);
      }
      case 'preview': {
        const session = current?.session;
        if (!session) return fail(id, 'preview: no session open');
        if (!(await catchUp(id, session))) return port.post({ type: 'cancelled', id }, []);
        const { width, height, data } = session.preview();
        const pixels = data.slice().buffer as ArrayBuffer;
        return port.post({ type: 'preview', id, width, height, pixels }, [pixels]);
      }
      default:
        return fail(id, `unknown request type: ${(request as { type: unknown }).type}`);
    }
  }

  /**
   * A session taken back up answers questions about its last encode as if it had just opened:
   * about no edits. False if stopped meanwhile.
   */
  async function catchUp(id: number, session: Session): Promise<boolean> {
    if (!behind) return true;
    if ((await drive(id, session.encodeSteps(EMPTY_DOC))) === STOPPED) return false;
    behind = false;
    return true;
  }

  function opened(id: number, session: Session, result: EncodeResult & { ok: true }): void {
    const first = { ...result, bytes: result.bytes.slice() };
    const reply = { ok: true as const, width: session.width, height: session.height, first };
    port.post({ type: 'opened', id, result: reply }, [first.bytes.buffer]);
  }

  async function pump(): Promise<void> {
    busy = true;
    try {
      for (let request = queue.shift(); request; request = queue.shift()) {
        if (request.type === 'cancel') continue;
        try {
          await run(request);
        } catch (error) {
          fail(request.id, error instanceof Error ? error.message : String(error));
        }
      }
    } finally {
      busy = false;
      aheadLater();
    }
  }

  function aheadLater(): void {
    if (aheadDue) return;
    aheadDue = true;
    setTimeout(workAhead, 0);
  }

  /** One slice of work ahead; another follows while there is more and nothing was asked. */
  function workAhead(): void {
    aheadDue = false;
    const session = current?.session;
    if (busy || queue.length > 0 || !session) return;
    const until = performance.now() + IDLE_SLICE_MS;
    let more = true;
    try {
      while (more && performance.now() < until) more = session.prefill(IDLE_MCUS);
    } catch {
      // Only ever work ahead: the next encode does what this could not.
      more = false;
    }
    if (more) aheadLater();
  }

  return (message: Request) => {
    if (typeof message !== 'object' || message === null)
      return fail(-1, 'a request must be an object');
    if (message.type === 'cancel') {
      const waiting = queue.findIndex((r) => r.type !== 'cancel' && r.id === message.target);
      if (waiting >= 0) {
        queue.splice(waiting, 1);
        port.post({ type: 'cancelled', id: message.target }, []);
      } else if (running === message.target) {
        stopping.add(message.target);
      }
      return;
    }
    queue.push(message);
    if (!busy) void pump();
  };
}

/**
 * The session keeps results by region object, and every message brings new objects: this hands
 * out the object seen before for a region with the same content, so that a document sent again
 * (undo, redo) is met as one encoded before. A region not seen before gets the part objects seen
 * before, so that a region grown by a stroke is extended rather than painted again from scratch
 * (see RegionRenderer). It remembers the regions of the last few documents.
 * @internal Exported for tests.
 */
export class RegionPool {
  private readonly byContent = new Map<string, Region>();
  private readonly parts = new Map<string, Part>();
  private readonly recent: string[][] = [];

  share(doc: EditDoc): EditDoc {
    const keys = doc.regions.map((region) => JSON.stringify(region));
    const shared = doc.regions.map((region, i) => {
      const known = this.byContent.get(keys[i]);
      if (known) return known;
      const pooled = { ...region, parts: region.parts.map((part) => this.part(part)) };
      this.byContent.set(keys[i], pooled);
      return pooled;
    });
    this.recent.push(keys);
    if (this.recent.length > KEPT_RESULTS + 1) {
      this.recent.shift();
      const live = new Set(this.recent.flat());
      for (const key of this.byContent.keys()) if (!live.has(key)) this.byContent.delete(key);
      const liveParts = new Set([...this.byContent.values()].flatMap((r) => r.parts));
      for (const [key, part] of this.parts) if (!liveParts.has(part)) this.parts.delete(key);
    }
    return { regions: shared };
  }

  private part(part: Part): Part {
    const key = JSON.stringify(part);
    const known = this.parts.get(key);
    if (known) return known;
    this.parts.set(key, part);
    return part;
  }
}
