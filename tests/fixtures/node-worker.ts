// A Node worker_threads Worker serving worker/protocol.ts, for tests/worker.test.ts.

import { parentPort } from 'node:worker_threads';
import { serve } from '../../src/worker/serve.ts';

const port = parentPort;
if (!port) throw new Error('node-worker.ts runs as a Worker');
const handle = serve({ post: (reply, transfer) => port.postMessage(reply, transfer) });
port.on('message', handle);
