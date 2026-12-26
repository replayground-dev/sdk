// One job and one request that change rows, with the driver that `DRIVER` names. `ROLE=worker`
// starts without a single query, like a worker that has just restarted.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Queue, Worker } from 'bullmq';
import pg from 'pg';
import postgres from 'postgres';

const url = process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test';
const redis = new URL(process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:56380');
const connection = { host: redis.hostname, port: Number(redis.port) };
const table = process.env['TABLE'] ?? '';
const name = process.env['QUEUE_NAME'] ?? '';

const pool = new pg.Pool({ connectionString: url, max: 2 });
const sql = postgres(url, { max: 2 });
const run = async (text: string): Promise<unknown> =>
  process.env['DRIVER'] === 'pg' ? pool.query(text) : sql.unsafe(text);
const work = async (): Promise<void> => {
  await run(`update ${table} set n = n + 1 where id = 1`);
  await run(`insert into ${table} (n) values (10)`);
};
const queue = new Queue(name, { connection });
const worker = new Worker(name, work, { connection });
await worker.waitUntilReady();
const server = createServer(async (request, response) => {
  if (request.url === '/job') await queue.add('change', {});
  else await work();
  response.end('ok');
}).listen(Number(process.env['PORT'] ?? 0), '127.0.0.1', () =>
  console.log(`ready ${(server.address() as AddressInfo).port}`),
);
