import { Worker } from 'node:worker_threads';
import { afterAll, describe, expect, it } from 'vitest';
import { applyEdit, type Edit, EMPTY_DOC, type Region } from '../src/edit/document.ts';
import { openSession } from '../src/session.ts';
import type { Reply, Request } from '../src/worker/protocol.ts';
import { RegionPool, serve } from '../src/worker/serve.ts';
import { background, box, brush, cover, focus, syntheticPhoto } from './helpers.ts';

/** The page's side: requests out, replies in, by id. */
function connect() {
  // Not the test runner's flags: the worker is plain Node.
  const worker = new Worker(new URL('./fixtures/node-worker.ts', import.meta.url), {
    execArgv: [],
  });
  const replies: Reply[] = [];
  const waiting = new Map<number, (reply: Reply) => void>();
  worker.on('message', (reply: Reply) => {
    replies.push(reply);
    if (reply.type !== 'progress') waiting.get(reply.id)?.(reply);
  });
  worker.on('error', (error) => {
    for (const resolve of waiting.values()) {
      resolve({ type: 'failed', id: -1, message: `worker: ${error.message}` });
    }
  });
  const send = (request: Request, transfer: ArrayBuffer[] = []) =>
    worker.postMessage(request, transfer);
  /** The reply that ends request `id`. */
  const end = (id: number) => new Promise<Reply>((resolve) => waiting.set(id, resolve));
  const ask = (request: Request & { id: number }, transfer: ArrayBuffer[] = []) => {
    const ended = end(request.id);
    send(request, transfer);
    return ended;
  };
  return { worker, replies, send, end, ask };
}

const picture = syntheticPhoto(1200, 900, 7);
const options = { budgetBytes: 60_000 };
const put = (region: Region): Edit => ({ type: 'put-region', region });
const face = put(focus('face', brush([500, 400, 700, 420], 90, 0.3)));
const blurred = put(background('rest', 'blur', box(0, 0, 1200, 900)));

describe('a session in a worker', () => {
  const page = connect();
  afterAll(() => page.worker.terminate());
  const here = openSession(picture, options);
  if (!here.ok) throw new Error('the picture opens');

  it('opens on transferred pixels and gives the file openSession() gives', async () => {
    const pixels = picture.data.slice().buffer;
    const reply = await page.ask(
      { type: 'open', id: 1, width: 1200, height: 900, pixels, options },
      [pixels],
    );
    expect(pixels.byteLength).toBe(0); // transferred, not copied
    if (reply.type !== 'opened' || !reply.result.ok) throw new Error(JSON.stringify(reply));
    expect(reply.result.first.bytes).toEqual(here.first.bytes);
    expect([reply.result.width, reply.result.height]).toEqual([
      here.session.width,
      here.session.height,
    ]);
    const progress = page.replies.filter((r) => r.type === 'progress' && r.id === 1);
    expect(progress.length).toBeGreaterThan(2);
    expect(progress.map((r) => (r.type === 'progress' ? r.steps : 0))).toEqual(
      progress.map((_, i) => i + 1),
    );
  });

  it('encodes a document to the same bytes as in this thread', async () => {
    const doc = applyEdit(EMPTY_DOC, face);
    const reply = await page.ask({ type: 'encode', id: 2, doc });
    const expected = here.session.encode(doc);
    if (reply.type !== 'encoded' || !reply.result.ok || !expected.ok)
      throw new Error(JSON.stringify(reply));
    expect(reply.result.bytes).toEqual(expected.bytes);
  });

  it('meets a document sent again without encoding it again', async () => {
    const doc = applyEdit(EMPTY_DOC, face);
    await page.ask({ type: 'encode', id: 3, doc: applyEdit(doc, blurred) });
    const again = await page.ask({ type: 'encode', id: 4, doc });
    if (again.type !== 'encoded' || !again.result.ok) throw new Error(JSON.stringify(again));
    expect(again.result.encodes).toBe(0);
  });

  it('hands out the file of a document, as it was encoded', async () => {
    const doc = applyEdit(EMPTY_DOC, put(cover('plate', box(300, 300, 200, 80), [0, 0, 0])));
    const encoded = await page.ask({ type: 'encode', id: 20, doc });
    const reply = await page.ask({ type: 'export', id: 21, doc });
    if (encoded.type !== 'encoded' || !encoded.result.ok) throw new Error(JSON.stringify(encoded));
    if (reply.type !== 'exported' || !reply.result.ok) throw new Error(JSON.stringify(reply));
    expect(reply.again).toBe(false);
    expect(reply.result.bytes).toEqual(encoded.result.bytes);
    await page.ask({ type: 'encode', id: 22, doc: applyEdit(EMPTY_DOC, face) });
  });

  it('hands over the region table and the rate map', async () => {
    const reply = await page.ask({ type: 'inspect', id: 5 });
    if (reply.type !== 'inspected') throw new Error(JSON.stringify(reply));
    expect(reply.table.rows.map((row) => row.id)).toEqual(['face', null]);
    expect(reply.map.bitsPerPixel).toBeInstanceOf(Float32Array);
    expect(reply.map.bitsPerPixel.length).toBe(reply.map.cellsX * reply.map.cellsY);
  });

  it('stops a running encode and drops a waiting one', async () => {
    const softer = put(background('rest', 'blur', box(0, 0, 1200, 900), 0.5));
    const doc = [face, softer].reduce(applyEdit, EMPTY_DOC);
    const running = page.end(6);
    const waiting = page.end(7);
    page.send({ type: 'encode', id: 6, doc: applyEdit(EMPTY_DOC, blurred) });
    page.send({ type: 'encode', id: 7, doc });
    page.send({ type: 'cancel', target: 7 });
    page.send({ type: 'cancel', target: 6 });
    expect(await waiting).toEqual({ type: 'cancelled', id: 7 });
    expect(await running).toEqual({ type: 'cancelled', id: 6 });
    // 6 was under way when it stopped; 7 never started.
    const ran = (id: number) => page.replies.some((r) => r.type === 'progress' && r.id === id);
    expect([ran(6), ran(7)]).toEqual([true, false]);
    // Nothing to inspect until an encode finishes; then all is as before.
    expect(await page.ask({ type: 'inspect', id: 8 })).toMatchObject({ type: 'failed', id: 8 });
    const reply = await page.ask({ type: 'encode', id: 9, doc });
    const expected = here.session.encode(doc);
    if (reply.type !== 'encoded' || !reply.result.ok || !expected.ok)
      throw new Error(JSON.stringify(reply));
    expect(reply.result.bytes).toEqual(expected.bytes);
  });

  it('sends the decoded picture', async () => {
    const reply = await page.ask({ type: 'preview', id: 10 });
    if (reply.type !== 'preview') throw new Error(JSON.stringify(reply));
    expect(new Uint8ClampedArray(reply.pixels)).toEqual(here.session.preview().data);
  });

  it('says what it cannot do, and goes on', async () => {
    const notDoc = { regions: [{ id: 'x' }] } as unknown as typeof EMPTY_DOC;
    expect(await page.ask({ type: 'encode', id: 11, doc: notDoc })).toMatchObject({
      type: 'failed',
      id: 11,
    });
    const pixels = new ArrayBuffer(10);
    expect(
      await page.ask({ type: 'open', id: 12, width: 4, height: 4, pixels, options }, [pixels]),
    ).toMatchObject({ type: 'failed', id: 12 });
    // A failed open still drops the session open before.
    const doc = applyEdit(EMPTY_DOC, face);
    expect(await page.ask({ type: 'encode', id: 13, doc })).toMatchObject({
      type: 'failed',
      message: 'encode: no session open',
    });
  });
});

describe('the session open before', () => {
  /** serve() in this thread, so that the same pixels can be sent twice. */
  function here() {
    const replies: Reply[] = [];
    const waiting = new Map<number, (reply: Reply) => void>();
    const handle = serve({
      post: (reply) => {
        replies.push(reply);
        if (reply.type !== 'progress') waiting.get(reply.id)?.(reply);
      },
    });
    const ask = (request: Request & { id: number }) =>
      new Promise<Reply>((resolve) => {
        waiting.set(request.id, resolve);
        handle(request);
      });
    const worked = (id: number) => replies.some((r) => r.type === 'progress' && r.id === id);
    return { ask, worked };
  }
  const small = syntheticPhoto(480, 360, 3);
  const doc = applyEdit(EMPTY_DOC, put(focus('f', brush([100, 100, 380, 120], 30, 0.3))));
  const bytesOf = (reply: Reply) => {
    if (reply.type === 'opened' && reply.result.ok) return reply.result.first.bytes;
    if (reply.type === 'encoded' && reply.result.ok) return reply.result.bytes;
    throw new Error(JSON.stringify(reply));
  };

  it('is taken back up at once, as it was, on the same pixels and options', async () => {
    const { ask, worked } = here();
    const pixels = small.data.slice().buffer;
    const open = (id: number, budgetBytes: number) =>
      ask({ type: 'open', id, width: 480, height: 360, pixels, options: { budgetBytes } });
    const first = bytesOf(await open(1, 20_000));
    const marked = bytesOf(await ask({ type: 'encode', id: 2, doc }));
    await open(3, 8_000);
    await ask({ type: 'encode', id: 4, doc });
    const back = await open(5, 20_000);
    expect(worked(5)).toBe(false);
    expect(bytesOf(back)).toEqual(first);
    // About no edits, as after opening.
    const table = await ask({ type: 'inspect', id: 6 });
    if (table.type !== 'inspected') throw new Error(JSON.stringify(table));
    expect(table.table.rows.map((r) => r.id)).toEqual([null]);
    const again = await ask({ type: 'encode', id: 7, doc });
    expect(bytesOf(again)).toEqual(marked);
    // And the other way.
    expect(await open(8, 8_000)).toMatchObject({ type: 'opened' });
    expect(worked(8)).toBe(false);
  });

  it('is not kept for other pixels', async () => {
    const { ask, worked } = here();
    const pixels = small.data.slice().buffer;
    const other = small.data.slice().buffer;
    const open = (id: number, buffer: ArrayBuffer) =>
      ask({
        type: 'open',
        id,
        width: 480,
        height: 360,
        pixels: buffer,
        options: { budgetBytes: 20_000 },
      });
    await open(1, pixels);
    await open(2, other);
    await open(3, pixels);
    expect(worked(3)).toBe(true);
  });
});

describe('the region pool', () => {
  it('hands out the objects seen before, down to the parts of a region that grew', () => {
    const pool = new RegionPool();
    const mark = focus('face', brush([500, 400, 700, 420], 90, 0.3));
    const first = pool.share(JSON.parse(JSON.stringify({ regions: [mark] })));
    const again = pool.share(JSON.parse(JSON.stringify({ regions: [mark] })));
    expect(again.regions[0]).toBe(first.regions[0]);
    const grown: Region = {
      ...mark,
      parts: [...mark.parts, { shape: box(0, 0, 10, 10), mode: 'subtract' }],
    };
    const next = pool.share(JSON.parse(JSON.stringify({ regions: [grown] })));
    expect(next.regions[0]).not.toBe(first.regions[0]);
    expect(next.regions[0].parts[0]).toBe(first.regions[0].parts[0]);
    expect(next.regions[0]).toEqual(grown);
  });
});
