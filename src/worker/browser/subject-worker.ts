// The subject worker: runs a background-removal model with onnxruntime-web and sends back the
// mask of the subject as 8-bit coverage at the model's input size: the matte softened, its holes
// filled and specks dropped (app/matte.ts). WebGPU when the page asks for it, else WebAssembly.
// The model's session is kept for the next picture.

import type * as Ort from 'onnxruntime-web';
import wasmAsyncify from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import wasmPlain from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import { type Spacing, soften, tidy } from '../../app/matte.ts';
import { resizedByArea } from './canvas.ts';

export type Backend = 'webgpu' | 'wasm';

export interface RunRequest {
  type: 'run';
  id: number;
  backend: Backend;
  /** Names the model file; a session for the same key is reused. */
  key: string;
  /** The model file; null when the worker already has `key`. */
  model: ArrayBuffer | null;
  inputName: string;
  size: number;
  mean: number;
  std: number;
  /** 'clip': the output is coverage already; 'minmax': stretch it to 0..1 first. */
  post: 'clip' | 'minmax';
  /** The picture: RGBA at size * size already, or as it is, to be resized here (canvas.ts). */
  pixels: ArrayBuffer | ImageBitmap;
  /** Picture pixels per model pixel, along each axis. */
  spacing: Spacing;
}

export type RunReply =
  | { type: 'done'; id: number; mask: ArrayBuffer; ms: number; threads: number }
  | { type: 'failed'; id: number; message: string; needsModel: boolean };

interface Scope {
  postMessage(message: RunReply, transfer: Transferable[]): void;
  onmessage: ((event: MessageEvent<RunRequest>) => void) | null;
}
const scope = self as unknown as Scope;

let runtime: { backend: Backend; ort: typeof Ort } | null = null;
let session: { key: string; session: Ort.InferenceSession } | null = null;

async function load(backend: Backend): Promise<typeof Ort> {
  if (runtime?.backend === backend) return runtime.ort;
  const ort = (
    backend === 'webgpu'
      ? await import('onnxruntime-web/webgpu')
      : await import('onnxruntime-web/wasm')
  ) as typeof Ort;
  ort.env.wasm.wasmPaths = { wasm: backend === 'webgpu' ? wasmAsyncify : wasmPlain };
  ort.env.wasm.proxy = false;
  ort.env.logLevel = 'error';
  runtime = { backend, ort };
  return ort;
}

/** The picture at the model's input size, RGBA. A bitmap is closed, whatever happens. */
function input(pixels: ArrayBuffer | ImageBitmap, size: number): Uint8Array | Uint8ClampedArray {
  if (pixels instanceof ArrayBuffer) return new Uint8Array(pixels);
  try {
    return resizedByArea(pixels, size, size).data;
  } finally {
    pixels.close();
  }
}

async function run(request: RunRequest): Promise<RunReply> {
  const { id, backend, key, size } = request;
  const rgba = input(request.pixels, size);
  const ort = await load(backend);
  if (session?.key !== key) {
    if (!request.model) return { type: 'failed', id, message: 'no model', needsModel: true };
    await session?.session.release();
    session = null;
    const created = await ort.InferenceSession.create(new Uint8Array(request.model), {
      executionProviders: [backend],
      graphOptimizationLevel: 'all',
      // Warnings about which nodes run on the CPU are expected; keep the console for errors.
      logSeverityLevel: 3,
    });
    session = { key, session: created };
  }
  const start = performance.now();
  const plane = size * size;
  const tensor = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    for (let c = 0; c < 3; c++)
      tensor[c * plane + i] = (rgba[i * 4 + c] / 255 - request.mean) / request.std;
  }
  const feeds = { [request.inputName]: new ort.Tensor('float32', tensor, [1, 3, size, size]) };
  const outputs = await session.session.run(feeds);
  const output = outputs[session.session.outputNames[0]];
  const values = (await output.getData()) as Float32Array;
  // A graphics driver that gets 16-bit floats wrong gives these; the page then tries the CPU.
  if (values.some((v) => Number.isNaN(v))) throw new Error('计算结果无效');
  let lo = 0;
  let hi = 1;
  if (request.post === 'minmax') {
    lo = Infinity;
    hi = -Infinity;
    for (let i = 0; i < plane; i++) {
      lo = Math.min(lo, values[i]);
      hi = Math.max(hi, values[i]);
    }
    if (!(hi > lo)) hi = lo + 1;
  }
  const matte = new Uint8Array(plane);
  for (let i = 0; i < plane; i++) {
    const v = (values[i] - lo) / (hi - lo);
    matte[i] = Math.round(255 * Math.min(1, Math.max(0, v)));
  }
  output.dispose();
  const mask = tidy(soften(matte), { width: size, height: size, data: rgba }, request.spacing);
  return {
    type: 'done',
    id,
    mask: mask.buffer,
    ms: performance.now() - start,
    threads: backend === 'wasm' ? (ort.env.wasm.numThreads ?? 1) : 0,
  };
}

scope.onmessage = async (event) => {
  const request = event.data;
  try {
    const reply = await run(request);
    scope.postMessage(reply, reply.type === 'done' ? [reply.mask] : []);
  } catch (error) {
    session = null;
    const message = error instanceof Error ? error.message : String(error);
    scope.postMessage({ type: 'failed', id: request.id, message, needsModel: true }, []);
  }
};
