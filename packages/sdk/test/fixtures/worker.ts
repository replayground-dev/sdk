// Workers the way most apps write them: nothing is called on them after `new Worker`.
// `ROLE` splits the app into a web process and a worker process.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Queue, Worker } from 'bullmq';

const redis = new URL(process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:56380');
const connection = { host: redis.hostname, port: Number(redis.port) };
const prefix = process.env['QUEUE_PREFIX'];
const name = process.env['QUEUE_NAME'] ?? 'plain';
const options = prefix === undefined ? { connection } : { connection, prefix };
const role = process.env['ROLE'];

const queue = role === 'worker' ? undefined : new Queue(name, options);
if (role !== 'web') {
  let isFirst = true;
  const autorun = process.env['AUTORUN'] !== 'false';
  const worker = new Worker(
    name,
    process.env['PROCESSOR'] === 'file'
      ? fileURLToPath(new URL('processor.cjs', import.meta.url))
      : async () => {
          if (!isFirst) return 'done';
          isFirst = false;
          throw new Error('Not yet');
        },
    { ...options, autorun },
  );
  if (!autorun) setTimeout(() => void worker.run(), 100);
}
const server = createServer(async (_, response) => {
  const backoff = Number(process.env['RETRY_IN'] ?? 0);
  await queue?.add('greet', { to: 'dana' }, backoff === 0 ? {} : { attempts: 2, backoff });
  response.end('ok');
}).listen(0, '127.0.0.1', () => console.log(`ready ${(server.address() as AddressInfo).port}`));
