// "选择主体": a background-removal model finds the subject, which becomes a focus region.
// Eraser comes with the page; RMBG-1.4 is downloaded from Hugging Face when asked for, with its
// size and progress shown, and kept in the browser's cache. WebGPU where there is one, else
// WebAssembly; if WebGPU fails, WebAssembly is tried before giving up.

import { canDecodeInWorker, resizedByArea } from '../worker/browser/canvas.ts';
import type { Backend, RunReply, RunRequest } from '../worker/browser/subject-worker.ts';
import { again } from './again.ts';
import { $ } from './dom.ts';
import { Drop } from './drops.ts';

export type ModelName = 'eraser' | 'rmbg14';

interface Variant {
  url: string;
  bytes: number;
}

interface Model {
  label: string;
  size: number;
  inputName: string;
  mean: number;
  std: number;
  post: 'clip' | 'minmax';
  bundled: boolean;
  webgpu: Variant;
  wasm: Variant;
}

const HF =
  'https://huggingface.co/briaai/RMBG-1.4/resolve/da1d078376e6691105a5530a374a010627fc60b5/onnx/';

export const MODELS: Record<ModelName, Model> = {
  eraser: {
    label: 'Eraser',
    size: 512,
    inputName: 'image',
    mean: 0,
    std: 1,
    post: 'clip',
    bundled: true,
    webgpu: { url: './models/eraser/model_fp16.onnx', bytes: 7_888_478 },
    wasm: { url: './models/eraser/model_int8.onnx', bytes: 4_075_400 },
  },
  rmbg14: {
    label: 'RMBG-1.4',
    size: 1024,
    inputName: 'input',
    mean: 0.5,
    std: 1,
    post: 'minmax',
    bundled: false,
    webgpu: { url: `${HF}model_fp16.onnx`, bytes: 88_217_533 },
    wasm: { url: `${HF}model_quantized.onnx`, bytes: 44_403_226 },
  },
};

const CACHE = 'wayb-models';
const MODEL_KEY = 'wayb-subject-model';
/** Less of the picture than this, and nothing was found. */
const MIN_COVERAGE = 0.005;

interface Picture {
  readonly display: ImageBitmap;
  readonly width: number;
  readonly height: number;
}

/** How long WebGPU may take before the CPU takes over: for the adapter, for a model's first run
 *  with its shaders to compile (8 s was seen), for another run. In milliseconds. */
const PATIENCE = { adapter: 3000, first: 25_000, again: 10_000 };

export interface SubjectHost {
  /** The picture open now: the same object as long as it is the same picture. */
  picture(): Picture | null;
  /** Resolves once no picture is being opened; null if none is. */
  opening(): Promise<void> | null;
  /** The subject of that picture. */
  found(width: number, height: number, data: Uint8Array): void;
  toast(text: string, error?: boolean): void;
  /** Shows `text` until something else is said or stillWorking(null) is called. */
  stillWorking(text: string | null): void;
}

const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;

class DownloadError extends Error {
  readonly received: number;
  constructor(message: string, received: number) {
    super(message);
    this.received = received;
  }
}

/** Model files kept in memory where the cache cannot keep them (no Cache Storage, no room). */
const memory = new Map<string, ArrayBuffer>();

/** Fetches a model file, from the cache if it is there; checks its size. */
async function fetchModel(
  variant: Variant,
  progress: (received: number) => void,
): Promise<ArrayBuffer> {
  const kept = memory.get(variant.url);
  if (kept) return kept.slice(0);
  const cache = await openCache();
  try {
    const hit = await cache?.match(variant.url);
    const buffer = await hit?.arrayBuffer();
    if (buffer?.byteLength === variant.bytes) return buffer;
    if (buffer) await cache?.delete(variant.url);
  } catch {
    // A cache that cannot be read: fetched again.
  }
  let response: Response;
  try {
    response = await fetch(variant.url);
  } catch {
    throw new DownloadError('连不上下载服务器', 0);
  }
  if (!response.ok || !response.body) throw new DownloadError(`服务器返回 ${response.status}`, 0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      progress(received);
    }
  } catch {
    throw new DownloadError('下载中断', received);
  }
  if (received !== variant.bytes) throw new DownloadError('文件不完整', received);
  const blob = new Blob(chunks as Uint8Array<ArrayBuffer>[]);
  const buffer = await blob.arrayBuffer();
  try {
    if (!cache) throw new Error('no cache');
    await cache.put(
      variant.url,
      new Response(blob, { headers: { 'Content-Length': String(received) } }),
    );
  } catch {
    // No room in the cache: kept until the page closes.
    memory.set(variant.url, buffer.slice(0));
  }
  return buffer;
}

/** Null where there is none: pages not over HTTPS, private windows, storage turned off. */
async function openCache(): Promise<Cache | null> {
  try {
    return await caches.open(CACHE);
  } catch {
    return null;
  }
}

async function isCached(variant: Variant): Promise<boolean> {
  if (memory.has(variant.url)) return true;
  try {
    return (await (await openCache())?.match(variant.url)) !== undefined;
  } catch {
    return false;
  }
}

let gpu: Promise<boolean> | null = null;
/** Whether WebGPU gives an adapter here. */
function hasWebGpu(): Promise<boolean> {
  gpu ??= (async () => {
    const nav = navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } };
    if (!nav.gpu) return false;
    const late = new Promise<null>((resolve) => setTimeout(resolve, PATIENCE.adapter, null));
    try {
      return (await Promise.race([nav.gpu.requestAdapter(), late])) !== null;
    } catch {
      return false;
    }
  })();
  return gpu;
}

/** The model picked last. Reading localStorage throws where storage is turned off. */
function keptModel(): ModelName {
  try {
    return localStorage.getItem(MODEL_KEY) === 'rmbg14' ? 'rmbg14' : 'eraser';
  } catch {
    return 'eraser';
  }
}

function keepModel(model: ModelName): void {
  try {
    localStorage.setItem(MODEL_KEY, model);
  } catch {
    // Until the page closes.
  }
}

export class SubjectPicker {
  model: ModelName = keptModel();
  private worker: Worker | null = null;
  private held: string | null = null;
  private next = 1;
  /** The picture being looked at; one opened meanwhile may be asked about and waits its turn. */
  private looking: Picture | null = null;
  /** Asked for while a picture is being opened: it is about that one. */
  private waiting = false;
  private work: Promise<void> = Promise.resolve();
  private downloading = false;
  private webgpuFailed = false;
  /** How the last run went, for the measurements in tests/e2e. */
  last: { backend: Backend; ms: number; threads: number; model: ModelName } | null = null;

  private readonly host: SubjectHost;
  private readonly panel: Drop;

  constructor(host: SubjectHost) {
    this.host = host;
    this.panel = new Drop($('subject-more'), $('subject-pop'), () => void this.renderPanel());
    for (const input of document.querySelectorAll<HTMLInputElement>('input[name="model"]')) {
      input.checked = input.value === this.model;
      input.addEventListener('change', () => {
        this.model = input.value as ModelName;
        keepModel(this.model);
        void this.renderPanel();
      });
    }
    $('download-go').addEventListener('click', () => void this.download());
  }

  openPanel(): void {
    this.panel.open();
  }

  private async backend(): Promise<Backend> {
    return !this.webgpuFailed && (await hasWebGpu()) ? 'webgpu' : 'wasm';
  }

  private async renderPanel(text?: string): Promise<void> {
    const backend = await this.backend();
    const rmbg = MODELS.rmbg14[backend];
    const cached = await isCached(rmbg);
    $('rmbg-note').textContent = cached ? '已下载' : `${mb(rmbg.bytes)}，从 Hugging Face 下载`;
    const download = $('download');
    download.hidden = this.model !== 'rmbg14' || (cached && !this.downloading && !text);
    $('download-go').hidden = this.downloading || cached;
    $('download-go').textContent = `下载 ${mb(rmbg.bytes)}`;
    if (text !== undefined) $('download-text').textContent = text;
    else if (!this.downloading) $('download-text').textContent = '';
    $('backend-note').textContent = backend === 'webgpu' ? '' : '没有 WebGPU，用 CPU 计算，较慢';
  }

  /** Downloads RMBG-1.4 for this browser's backend; true when it is ready. */
  async download(): Promise<ArrayBuffer | null> {
    if (this.downloading) return null;
    this.downloading = true;
    const variant = MODELS.rmbg14[await this.backend()];
    const bar = $('download-bar');
    try {
      await this.renderPanel(`已下载 0 / ${mb(variant.bytes)}`);
      const buffer = await fetchModel(variant, (received) => {
        bar.style.width = `${((received / variant.bytes) * 100).toFixed(1)}%`;
        $('download-text').textContent = `已下载 ${mb(received)} / ${mb(variant.bytes)}`;
      });
      this.downloading = false;
      bar.style.width = '0';
      await this.renderPanel('下载完成');
      return buffer;
    } catch (error) {
      this.downloading = false;
      bar.style.width = '0';
      const received = error instanceof DownloadError ? error.received : 0;
      const why = error instanceof Error ? error.message : String(error);
      await this.renderPanel(
        `下载失败：${why}，已下载 ${mb(received)} / ${mb(variant.bytes)}。再点一次重新下载`,
      );
      return null;
    }
  }

  /** Runs the model in the worker; without an answer after `patience` ms, the worker is stopped. */
  private send(
    request: Omit<RunRequest, 'id'>,
    transfer: Transferable[],
    patience: number,
  ): Promise<RunReply> {
    this.worker ??= new Worker(new URL('../worker/browser/subject-worker.ts', import.meta.url), {
      type: 'module',
    });
    const worker = this.worker;
    const id = this.next++;
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const end = (reply: RunReply) => {
        clearTimeout(timer);
        worker.removeEventListener('message', done);
        worker.removeEventListener('error', failed);
        resolve(reply);
      };
      const giveUp = (message: string) => {
        worker.terminate();
        this.worker = null;
        this.held = null;
        end({ type: 'failed', id, message, needsModel: true });
      };
      const done = (event: MessageEvent<RunReply>) => {
        if (event.data.id === id) end(event.data);
      };
      const failed = (event: ErrorEvent) => {
        event.preventDefault();
        giveUp(event.message || '无法启动');
      };
      if (patience < Number.POSITIVE_INFINITY)
        timer = setTimeout(() => giveUp('没有响应'), patience);
      worker.addEventListener('message', done);
      worker.addEventListener('error', failed);
      worker.postMessage({ ...request, id }, transfer);
    });
  }

  /** The button shows that a search is on, for as long as it is. */
  private showWork(): void {
    const on = this.waiting || this.looking !== null;
    const button = $<HTMLButtonElement>('subject');
    button.classList.toggle('working', on);
    if (on) button.setAttribute('aria-busy', 'true');
    else button.removeAttribute('aria-busy');
    this.host.stillWorking(on ? '正在选择主体' : null);
  }

  /**
   * Looks for the subject of the picture open now, or of the one being opened. Dropped if another
   * one is opened after that.
   */
  async run(): Promise<void> {
    if (this.waiting) return;
    const opening = this.host.opening();
    if (opening) {
      this.waiting = true;
      this.showWork();
      await opening;
      this.waiting = false;
      this.showWork();
    }
    const picture = this.host.picture();
    if (!picture || this.looking === picture) return;
    const name = this.model;
    if (!MODELS[name].bundled && !(await isCached(MODELS[name][await this.backend()]))) {
      this.openPanel();
      return;
    }
    // Clicked twice, or another picture opened, while that was looked up.
    if (this.looking === picture || this.host.picture() !== picture) return;
    this.looking = picture;
    this.showWork();
    const before = this.work;
    this.work = (async () => {
      await before;
      let say = () => {};
      try {
        if (this.host.picture() === picture) say = await this.look(name, picture);
      } catch (error) {
        say = this.failure(error instanceof Error ? error.message : String(error));
      }
      if (this.looking === picture) {
        this.looking = null;
        this.showWork();
      }
      say();
    })();
    await this.work;
  }

  private failure(why: string): () => void {
    return () => this.host.toast(`选择主体失败：${why}`, true);
  }

  /** Marks the subject; returns what tells how it went. */
  private async look(name: ModelName, picture: Picture): Promise<() => void> {
    const model = MODELS[name];
    let reply = await this.attempt(name, picture);
    if (reply?.type === 'failed' && (await this.backend()) === 'webgpu') {
      this.webgpuFailed = true;
      // The WebAssembly file of a downloaded model is another download: ask first.
      if (!model.bundled && !(await isCached(model.wasm))) {
        this.openPanel();
        return () =>
          this.host.toast(`WebGPU 出错，用 CPU 计算要另外下载 ${mb(model.wasm.bytes)}`, true);
      }
      reply = await this.attempt(name, picture);
    }
    if (!reply || this.host.picture() !== picture) return () => {};
    if (reply.type === 'failed') return this.failure(reply.message);
    const mask = new Uint8Array(reply.mask);
    let sum = 0;
    for (const v of mask) sum += v;
    if (sum / (255 * mask.length) < MIN_COVERAGE)
      return () => this.host.toast('没找到主体，可以用画笔涂出来', true);
    this.host.found(model.size, model.size, mask);
    return () => this.host.toast('已标出主体');
  }

  /** One run of the model; null if the picture is no longer open. */
  private async attempt(name: ModelName, picture: Picture): Promise<RunReply | null> {
    const model = MODELS[name];
    const backend = await this.backend();
    const variant = model[backend];
    const key = `${name}:${backend}`;
    let file: ArrayBuffer | null = null;
    if (this.held !== key) {
      try {
        file = await again(() => fetchModel(variant, () => {}));
      } catch (error) {
        return {
          type: 'failed',
          id: 0,
          message: error instanceof Error ? error.message : String(error),
          needsModel: true,
        };
      }
    }
    // Its bitmap goes with the picture.
    if (this.host.picture() !== picture) return null;
    // Resized by the worker, in its own arithmetic rather than a canvas's, which differs from one
    // browser to another (and so did the subject); here where a worker cannot read pixels.
    const pixels = canDecodeInWorker()
      ? await createImageBitmap(picture.display)
      : (resizedByArea(picture.display, model.size, model.size).data.buffer as ArrayBuffer);
    const request = {
      type: 'run' as const,
      backend,
      key,
      model: file,
      inputName: model.inputName,
      size: model.size,
      mean: model.mean,
      std: model.std,
      post: model.post,
      pixels,
      spacing: { x: picture.width / model.size, y: picture.height / model.size },
    };
    let patience = Number.POSITIVE_INFINITY;
    if (backend === 'webgpu') patience = file ? PATIENCE.first : PATIENCE.again;
    const reply = await this.send(request, file ? [file, pixels] : [pixels], patience);
    if (reply.type === 'done') {
      this.held = key;
      this.last = { backend, ms: reply.ms, threads: reply.threads, model: name };
    } else this.held = null;
    return reply;
  }
}
