import { createServer } from 'node:http';
import { Queue, Worker } from 'bullmq';
import nodemailer from 'nodemailer';
import pg from 'pg';
import postgres from 'postgres';

const url = process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test';
const redis = new URL(process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:56380');
const connection = { host: redis.hostname, port: Number(redis.port) };
const prefix = `bench${process.pid}`;
const sql = postgres(url, { max: 4 });
const pool = new pg.Pool({ connectionString: url, max: 4 });
const mail = nodemailer.createTransport({ jsonTransport: true });
const queue = new Queue('jobs', { connection, prefix });
let finished: (() => void) | undefined;
let left = 0;
const worker = new Worker(
  'jobs',
  async () => {
    left -= 1;
    if (left === 0) finished?.();
  },
  { connection, prefix },
);
const target = createServer((_, response) => response.end('{"ok":true}')).listen(0, '127.0.0.1');
const outside = (): string => `http://127.0.0.1:${(target.address() as { port: number }).port}/`;

/** Steps that each route records, not counting the request itself. */
const routes: Record<string, () => Promise<void>> = {
  async postgres() {
    for (let index = 0; index < 20; index += 1)
      await sql`select ${index}::int as id, 'a@b.c' as email, 'Dana' as name`;
  },
  async pg() {
    for (let index = 0; index < 20; index += 1)
      await pool.query("select $1::int as id, 'a@b.c' as email", [index]);
  },
  async fetch() {
    // Each call is two steps: the call, and the request that this same process answers.
    for (let index = 0; index < 10; index += 1) await (await fetch(outside())).text();
  },
  async email() {
    for (let index = 0; index < 20; index += 1)
      await mail.sendMail({
        from: 'a@b.c',
        html: '<b>Hi</b>',
        subject: 'Hi',
        text: 'Hi',
        to: 'd@b.c',
      });
  },
  async jobs() {
    left = 10;
    const done = new Promise<void>((resolve) => (finished = resolve));
    for (let index = 0; index < 10; index += 1)
      await queue.add('job', { index, to: 'd@b.c' }, { removeOnComplete: true });
    await done;
  },
};

await worker.waitUntilReady();
const server = createServer(async (request, response) => {
  const name = request.url?.slice(1) ?? '';
  if (name === 'cpu') {
    const thread = process.threadCpuUsage();
    const all = process.cpuUsage();
    return void response.end(JSON.stringify([thread.system + thread.user, all.system + all.user]));
  }
  await routes[name]?.();
  response.end('ok');
}).listen(0, '127.0.0.1', () =>
  process.stdout.write(`ready ${(server.address() as { port: number }).port}\n`),
);
