// The page's side of the session workers. One worker holds the session on the whole picture;
// for large pictures a second one holds a session on a smaller copy, whose results come first
// and are shown until the real one arrives. The page says what it wants (document, limit, size);
// `status` says where that stands. Anything outdated is cancelled, so that whatever is reported
// is about what is wanted now, on the picture loaded now.

import { type EditDoc, EMPTY_DOC } from '../edit/document.ts';
import {
  type EncodeResult,
  firstSize,
  type OpenFailure,
  type RateMap,
  type RegionTable,
  type SessionOptions,
} from '../session.ts';
import { canDecodeInWorker } from '../worker/browser/canvas.ts';
import { decode } from '../worker/browser/decode.ts';
import type { LoadReply, PageReply, PageRequest } from '../worker/browser/messages.ts';
import { PROXY_FROM_PIXELS } from '../worker/browser/messages.ts';
import type { OpenReply } from '../worker/protocol.ts';

type Body<T> = T extends unknown ? Omit<T, 'id'> : never;

/** A worker and the requests waiting for an answer from it. */
class Channel {
  private next = 1;
  private readonly waiting = new Map<number, (reply: PageReply) => void>();
  readonly worker: Worker;
  /** Whether the worker has answered at all; one that fails before it does never will. */
  private heard = false;
  private broken: string | null = null;

  constructor(worker: Worker) {
    this.worker = worker;
    worker.onmessage = (event: MessageEvent<PageReply>) => {
      this.heard = true;
      const reply = event.data;
      if (reply.type === 'progress') return;
      const done = this.waiting.get(reply.id);
      if (!done) return;
      this.waiting.delete(reply.id);
      done(reply);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      if (!this.heard)
        this.broken = `计算进程没有启动（${event.message || '脚本加载失败'}），请刷新页面`;
      const message = this.broken ?? (event.message || '计算出错');
      for (const [id, done] of this.waiting) done({ type: 'failed', id, message });
      this.waiting.clear();
    };
  }

  /** Sends a request; `then` gets its last reply, unless it is cancelled first. */
  send(request: Body<PageRequest>, transfer: Transferable[], then: (reply: PageReply) => void) {
    const id = this.next++;
    if (this.broken) {
      const message = this.broken;
      queueMicrotask(() => then({ type: 'failed', id, message }));
      return id;
    }
    this.waiting.set(id, then);
    this.worker.postMessage({ ...request, id } as PageRequest, transfer);
    return id;
  }

  /** Stops a request; its answer, if any comes, is dropped. */
  cancel(id: number): void {
    if (!this.waiting.delete(id)) return;
    this.worker.postMessage({ type: 'cancel', target: id } satisfies PageRequest);
  }

  close(): void {
    this.waiting.clear();
    this.worker.terminate();
  }
}

const sessionWorker = () =>
  new Worker(new URL('../worker/browser/session-worker.ts', import.meta.url), { type: 'module' });

export interface Want {
  doc: EditDoc;
  budget: number;
  size: SessionOptions['size'];
}

export type Encoded = EncodeResult & { ok: true };

/** Where the bytes of a result went. */
export interface Detail {
  table: RegionTable;
  map: RateMap;
}

export type Why =
  /** The limit is too small for the unmarked picture at any size allowed, or the size is no good. */
  | { kind: 'size'; failure: OpenFailure }
  /** The limit is too small with these marks. */
  | { kind: 'marks'; minBytes: number }
  | { kind: 'error'; message: string };

export interface Done {
  readonly at: 'done';
  readonly want: Want;
  readonly result: Encoded;
  /** Comes a little after the result. */
  readonly detail: Detail | null;
}

export interface Failed {
  readonly at: 'failed';
  readonly want: Want;
  readonly why: Why;
}

/** Idle: nothing is wanted (no picture, or stopped). Computing: the real session is at work on
 *  `want`. Done and failed: it has answered, for `want`. */
export type Status =
  { readonly at: 'idle' } | { readonly at: 'computing'; want: Want } | Done | Failed;

const IDLE: Status = { at: 'idle' };

export interface Listener {
  /** The status has changed, other than by its detail. */
  changed(status: Status): void;
  /** The status now has its detail. */
  detailed(status: Done): void;
  /** A result from the smaller copy, for what is being computed. */
  preview(result: Encoded): void;
  /** The file for an empty document at the size and limit wanted now: plain compression. */
  plain(bytes: Uint8Array, width: number, height: number): void;
}

/** What a lane hears from its worker, always about what it was asked last. */
interface LaneHost {
  open(options: SessionOptions, then: (reply: PageReply) => void): number;
  opened(reply: OpenReply & { ok: true }): void;
  encoded(result: EncodeResult): void;
  inspected(detail: Detail): void;
  /** The session could not be opened, or a request went wrong. */
  failed(why: Why): void;
}

/** One worker's session: kept on the options wanted, fed the document wanted. */
class Lane {
  private key: string | null = null;
  private doc: EditDoc | null = null;
  private opening: number | null = null;
  private encoding: number | null = null;
  private inspecting: number | null = null;
  /** Why there is no session on the options of `key`: asking again would give the same. */
  private refused: Why | null = null;
  readonly channel: Channel;
  private readonly host: LaneHost;

  constructor(channel: Channel, host: LaneHost) {
    this.channel = channel;
    this.host = host;
  }

  sync(doc: EditDoc, options: SessionOptions): void {
    const key = JSON.stringify(options);
    if (key !== this.key) {
      this.stop();
      this.key = key;
      this.doc = EMPTY_DOC;
      this.opening = this.host.open(options, (reply) => this.opened(reply));
      if (doc === EMPTY_DOC) this.inspect();
    }
    if (this.refused) {
      this.doc = doc;
      this.host.failed(this.refused);
      return;
    }
    if (doc === this.doc) return;
    this.cancel(this.encoding, this.inspecting);
    this.doc = doc;
    this.encoding = this.channel.send({ type: 'encode', doc }, [], (reply) => {
      this.encoding = null;
      if (reply.type === 'encoded') this.host.encoded(reply.result);
      else if (reply.type === 'failed') this.host.failed({ kind: 'error', message: reply.message });
    });
    this.inspect();
  }

  private opened(reply: PageReply): void {
    this.opening = null;
    if (reply.type === 'opened' && reply.result.ok) {
      this.host.opened(reply.result);
      return;
    }
    // What was asked of the session that is not there has no answer of its own.
    this.cancel(this.encoding, this.inspecting);
    this.encoding = this.inspecting = null;
    if (reply.type === 'opened' && !reply.result.ok) {
      this.refused = { kind: 'size', failure: reply.result };
      this.host.failed(this.refused);
    } else {
      // Something went wrong (no memory, say): the next sync() tries again.
      this.key = null;
      const message = reply.type === 'failed' ? reply.message : '没有结果';
      this.host.failed({ kind: 'error', message });
    }
  }

  private inspect(): void {
    this.inspecting = this.channel.send({ type: 'inspect' }, [], (reply) => {
      this.inspecting = null;
      if (reply.type === 'inspected') this.host.inspected({ table: reply.table, map: reply.map });
    });
  }

  private cancel(...ids: (number | null)[]): void {
    for (const id of ids) if (id !== null) this.channel.cancel(id);
  }

  /** Stops what is under way; the session, if it is open, stays for the next sync(). */
  pause(): void {
    if (this.opening !== null) this.key = null;
    if (this.busy || this.inspecting !== null) this.doc = null;
    this.cancel(this.opening, this.encoding, this.inspecting);
    this.opening = this.encoding = this.inspecting = null;
  }

  /** Stops everything and forgets the session. */
  stop(): void {
    this.pause();
    this.key = null;
    this.doc = null;
    this.refused = null;
  }

  get busy(): boolean {
    return this.opening !== null || this.encoding !== null;
  }
}

export interface Loaded {
  width: number;
  height: number;
  notes: string[];
  display: ImageBitmap;
}

export type LoadResult = { ok: true; loaded: Loaded } | { ok: false; message: string };

export type Checked = { ok: true; result: Encoded } | { ok: false; message: string };

/** Pixels of the smaller copy that previews come from. */
const PROXY_PIXELS = 1e6;

export class Engine {
  /** Set by the page before the first load(). */
  listener: Listener | null = null;
  private readonly main: Channel;
  private readonly lane: Lane;
  private proxy: { lane: Lane; width: number; height: number; pixels: ArrayBuffer } | null = null;
  private source = { width: 0, height: 0 };
  private state: Status = IDLE;
  /** A file is being decoded: what is wanted meanwhile waits for how that ends. */
  private loading = false;
  /** Output size of the real session for the options it has open; null until it says. */
  private output: { key: string; width: number; height: number } | null = null;

  constructor() {
    this.main = new Channel(sessionWorker());
    this.lane = new Lane(this.main, {
      open: (options, then) => this.main.send({ type: 'open-loaded', options }, [], then),
      opened: (opened) => this.opened(opened),
      encoded: (result) => this.encoded(result),
      inspected: (detail) => {
        if (this.state.at !== 'done') return;
        this.state = { ...this.state, detail };
        this.listener?.detailed(this.state);
      },
      failed: (why) => {
        if (this.state.at === 'computing')
          this.become({ at: 'failed', want: this.state.want, why });
      },
    });
  }

  get status(): Status {
    return this.state;
  }

  private become(status: Status): void {
    this.state = status;
    this.listener?.changed(status);
  }

  /**
   * Decodes a file. If that works, it is the picture from now on, with nothing wanted yet; if not,
   * the picture before stays, and what was wanted on it goes on.
   */
  async load(bytes: ArrayBuffer, name: string): Promise<LoadResult> {
    this.loading = true;
    if (this.state.at === 'computing') this.lane.pause();
    this.proxy?.lane.pause();
    const reply = await this.decoded(bytes, name);
    this.loading = false;
    if (!reply.ok) {
      if (this.state.at === 'computing') this.compute(this.state.want);
      return reply;
    }
    this.clear();
    const { width, height, notes, display, proxy } = reply;
    this.source = { width, height };
    if (proxy) this.proxy = { ...proxy, lane: this.proxyLane(proxy) };
    return { ok: true, loaded: { width, height, notes, display } };
  }

  private async decoded(bytes: ArrayBuffer, name: string): Promise<LoadReply> {
    const ask = (request: Body<PageRequest>, transfer: Transferable[]) =>
      new Promise<LoadReply>((resolve) => {
        this.main.send(request, transfer, (reply) => {
          if (reply.type === 'loaded') resolve(reply.result);
          else if (reply.type === 'failed')
            resolve({ ok: false, message: `无法打开：${reply.message}` });
          else resolve({ ok: false, message: '无法打开' });
        });
      });
    if (canDecodeInWorker())
      return ask({ type: 'load', bytes, name, proxyPixels: PROXY_PIXELS }, [bytes]);
    // No canvas in workers: decode here, and hand the pixels over.
    try {
      const decoded = await decode(new Uint8Array(bytes), name);
      if (!decoded.ok) return decoded;
      const { image, notes } = decoded;
      const pixels = image.data.buffer as ArrayBuffer;
      const file = { width: image.width, height: image.height, pixels, notes };
      return ask({ type: 'load-decoded', decoded: file, proxyPixels: PROXY_PIXELS }, [pixels]);
    } catch (error) {
      return { ok: false, message: `无法打开：${error instanceof Error ? error.message : error}` };
    }
  }

  private proxyLane(proxy: { width: number; height: number; pixels: ArrayBuffer }): Lane {
    const channel = new Channel(sessionWorker());
    const show = (result: Encoded) => {
      if (this.state.at === 'computing') this.listener?.preview(result);
    };
    return new Lane(channel, {
      open: (options, then) => {
        const { width, height } = proxy;
        const pixels = proxy.pixels.slice(0);
        return channel.send({ type: 'open', width, height, pixels, options }, [pixels], then);
      },
      opened: ({ first }) => {
        if (this.state.at === 'computing' && this.state.want.doc === EMPTY_DOC) show(first);
      },
      encoded: (result) => {
        if (result.ok) show(result);
      },
      inspected: () => {},
      failed: () => {},
    });
  }

  /** Asks for a result for `want`; the listener hears of it. */
  update(want: Want): void {
    if (this.state.at !== 'idle') {
      const now = this.state.want;
      if (now.doc === want.doc && now.budget === want.budget && now.size === want.size) return;
    }
    this.become({ at: 'computing', want });
    if (!this.loading) this.compute(want);
  }

  private compute(want: Want): void {
    this.lane.sync(want.doc, { budgetBytes: want.budget, size: want.size });
    this.syncProxy(want);
  }

  private syncProxy(want: Want): void {
    const proxy = this.proxy;
    if (!proxy || this.state.at !== 'computing') return;
    const key = optionsKey(want);
    const said = this.output?.key === key ? this.output : null;
    if (said && said.width * said.height <= PROXY_FROM_PIXELS) {
      proxy.lane.stop();
      return;
    }
    // Until the real session says its size, the size it tries first: mostly the one it keeps,
    // and the copy's session then goes on as it is.
    const output =
      said ?? (typeof want.size === 'object' ? want.size : firstSize(this.source, want.budget));
    // As many bits per pixel as the real one.
    const budget = Math.round(
      (want.budget * proxy.width * proxy.height) / (output.width * output.height),
    );
    proxy.lane.sync(want.doc, {
      budgetBytes: Math.max(1, budget),
      size: { width: proxy.width, height: proxy.height },
      documentSize: this.source,
    });
  }

  private opened({ width, height, first }: OpenReply & { ok: true }): void {
    if (this.state.at !== 'computing') return;
    const { want } = this.state;
    this.output = { key: optionsKey(want), width, height };
    this.listener?.plain(first.bytes, width, height);
    if (want.doc === EMPTY_DOC) this.encoded(first);
    else this.syncProxy(want);
  }

  private encoded(result: EncodeResult): void {
    if (this.state.at !== 'computing') return;
    const { want } = this.state;
    if (result.ok) this.become({ at: 'done', want, result, detail: null });
    else this.become({ at: 'failed', want, why: { kind: 'marks', minBytes: result.minBytes } });
  }

  /**
   * The file of the result there is, to hand out: the worker first makes sure that what the covers
   * hide is not in it, and encodes the whole picture again if it is. Only while done.
   */
  checked(): Promise<Checked> {
    const asked = this.state;
    if (asked.at !== 'done') throw new Error('checked: no result');
    return new Promise((resolve) => {
      this.main.send({ type: 'export', doc: asked.want.doc }, [], (reply) => {
        if (reply.type !== 'exported') {
          const message = reply.type === 'failed' ? reply.message : '没有结果';
          return resolve({ ok: false, message });
        }
        const { result, again } = reply;
        if (!result.ok) return resolve({ ok: false, message: '装不下' });
        if (again && this.state.at === 'done' && this.state.want === asked.want)
          this.become({ ...this.state, result });
        resolve({ ok: true, result });
      });
    });
  }

  /** Stops all work and wants nothing until the next update(). The picture stays loaded. */
  stop(): void {
    this.lane.pause();
    this.proxy?.lane.pause();
    if (this.state.at !== 'idle') this.become(IDLE);
  }

  /** Forgets the picture and everything about it. */
  clear(): void {
    this.lane.stop();
    this.proxy?.lane.stop();
    this.proxy?.lane.channel.close();
    this.proxy = null;
    this.output = null;
    if (this.state.at !== 'idle') this.become(IDLE);
  }
}

const optionsKey = (want: Want): string =>
  JSON.stringify({ budgetBytes: want.budget, size: want.size });
