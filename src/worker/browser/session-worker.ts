// The session worker: worker/serve.ts behind postMessage, plus decoding files (messages.ts).
// Requests run in the order they arrive; a load holds back the requests after it until the file
// is decoded. Cancels go through at once.

import type { RgbaImage } from '../../image.ts';
import type { Reply } from '../protocol.ts';
import { serve } from '../serve.ts';
import { decode, scaledCopy } from './decode.ts';
import {
  type DecodedFile,
  type LoadReply,
  type PageReply,
  type PageRequest,
  PROXY_FROM_PIXELS,
} from './messages.ts';

interface Scope {
  postMessage(message: PageReply, transfer: Transferable[]): void;
  onmessage: ((event: MessageEvent<PageRequest>) => void) | null;
}
const scope = self as unknown as Scope;

const handle = serve({ post: (reply: Reply, transfer) => scope.postMessage(reply, transfer) });
let loaded: RgbaImage | null = null;
let chain: Promise<void> = Promise.resolve();

async function load(
  id: number,
  file: { bytes: ArrayBuffer; name: string } | DecodedFile,
  proxyPixels: number,
) {
  let reply: LoadReply;
  const transfer: Transferable[] = [];
  try {
    const decoded =
      'bytes' in file
        ? await decode(new Uint8Array(file.bytes), file.name)
        : {
            ok: true as const,
            ...file,
            image: {
              width: file.width,
              height: file.height,
              data: new Uint8ClampedArray(file.pixels),
            },
          };
    if (!decoded.ok) reply = decoded;
    else {
      const { image } = decoded;
      const display = await createImageBitmap(
        new ImageData(image.data as Uint8ClampedArray<ArrayBuffer>, image.width, image.height),
      );
      let proxy = null;
      if (proxyPixels > 0 && image.width * image.height > PROXY_FROM_PIXELS) {
        const copy = await scaledCopy(image, proxyPixels);
        proxy = { width: copy.width, height: copy.height, pixels: copy.data.buffer as ArrayBuffer };
        transfer.push(proxy.pixels);
      }
      transfer.push(display);
      reply = {
        ok: true,
        width: image.width,
        height: image.height,
        notes: decoded.notes,
        display,
        proxy,
      };
      loaded = image;
    }
  } catch (error) {
    // Out of memory, mostly.
    reply = { ok: false, message: `无法打开：${error instanceof Error ? error.message : error}` };
  }
  scope.postMessage({ type: 'loaded', id, result: reply }, transfer);
}

function run(message: PageRequest): Promise<void> | void {
  switch (message.type) {
    case 'load':
      return load(message.id, message, message.proxyPixels);
    case 'load-decoded':
      return load(message.id, message.decoded, message.proxyPixels);
    case 'open-loaded':
      if (!loaded) {
        scope.postMessage({ type: 'failed', id: message.id, message: 'open: nothing loaded' }, []);
        return;
      }
      return handle({
        type: 'open',
        id: message.id,
        width: loaded.width,
        height: loaded.height,
        pixels: loaded.data.buffer as ArrayBuffer,
        options: message.options,
      });
    default:
      return handle(message);
  }
}

scope.onmessage = (event) => {
  const message = event.data;
  if (message?.type === 'cancel') return handle(message);
  chain = chain.then(() => run(message));
};
