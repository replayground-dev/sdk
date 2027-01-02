// A small app with every supported library. Each route returns what the app itself observed,
// so the same calls can be compared with and without the SDK.
import { once } from 'node:events';
import { createServer } from 'node:http';
import http from 'node:http';
import { step } from '@replayground/sdk';
import { FlowProducer, Queue, Worker } from 'bullmq';
import nodemailer from 'nodemailer';
import pg from 'pg';
import Cursor from 'pg-cursor';
import QueryStream from 'pg-query-stream';
import postgres from 'postgres';
import * as undici from 'undici';

const redis = new URL(process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:56380');
const url = process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test';
const connection = { host: redis.hostname, port: Number(redis.port) };
const prefix = process.env['TEST_PREFIX'] ?? 'test';
const sql = postgres(url, { max: 2, onnotice: () => undefined });
const pool = new pg.Pool({ connectionString: url, max: 2 });
const mail = nodemailer.createTransport({ jsonTransport: true });
const brokenMail = nodemailer.createTransport({ host: '127.0.0.1', port: 1 });
const queue = new Queue('jobs', { connection, prefix });
/** Nothing works on this one, so whatever is added stays. */
const later = new Queue('later', { connection, prefix });
const flows = new FlowProducer({ connection, prefix });
const keptFetch = globalThis.fetch;
let broken = true;
const outcomes: string[] = [];

const other = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    outcomes.push(`outside ${request.method} ${request.url} ${body}`);
    if (request.url === '/redirects') return response.writeHead(302, { location: '/landed' }).end();
    if (request.url === '/breaks') {
      response.writeHead(200, { 'content-length': '100' });
      response.write('half');
      return void setTimeout(() => response.destroy(), 20);
    }
    response.writeHead(request.url === '/fail' ? 503 : 200, { 'content-type': 'application/json' });
    response.end('{"charged":true,"api_key":"plain-secret-1"}');
  });
}).listen(0, '127.0.0.1');
const outside = () => `http://127.0.0.1:${(other.address() as { port: number }).port}`;

/** An address where nothing listens: a port that was free a moment ago. */
const taken = createServer().listen(0, '127.0.0.1');
await once(taken, 'listening');
const nowhere = `http://127.0.0.1:${(taken.address() as { port: number }).port}/`;
await new Promise((resolve) => taken.close(resolve));

const worker = new Worker(
  'jobs',
  async (job) => {
    if (job.name === 'outside') return (await fetch(`${outside()}/stubborn`)).status;
    if (job.name === 'slow-mail') {
      await new Promise((resolve) => setTimeout(resolve, 600));
      const { messageId } = await mail.sendMail({ subject: 'Slow', to: 'slow@test.dev' });
      outcomes.push(`mail ${messageId}`);
      return 'done';
    }
    if (job.name === 'send-invite') {
      if (broken) throw new Error('No template named invite');
      const charge = await fetch(`${outside()}/charge`, {
        method: 'POST',
        body: JSON.stringify({ to: job.data.to }),
      });
      // The way axios and Stripe call out.
      await new Promise((resolve, reject) => {
        const request = http.request(
          `${outside()}/legacy-charge`,
          { method: 'POST', headers: { 'content-type': 'application/json' } },
          (response) => {
            let answer = '';
            response.on('data', (chunk) => (answer += chunk));
            response.on('end', () => {
              outcomes.push(`answered ${answer}`);
              resolve(answer);
            });
          },
        );
        request.on('error', reject);
        request.end('{}');
      });
      await sql`insert into notes (body) values (${job.data.to})`;
      await mail.sendMail({
        from: 'app@test.dev',
        to: job.data.to,
        subject: 'Join us',
        html: '<b>Hi</b>',
        text: 'Hi',
      });
      outcomes.push(`sent ${job.data.to} ${charge.status}`);
    }
    return 'done';
  },
  { connection, prefix },
);
worker.on('error', () => undefined);

const message = (error: unknown): string =>
  `${(error as Error).name}: ${(error as Error).message} ${(error as { code?: string }).code ?? ''}`;
const attempt = async (work: () => unknown): Promise<unknown> => {
  try {
    return await work();
  } catch (error) {
    return message(error);
  }
};
let unhandled: string[] = [];
process.on('unhandledRejection', (error) => unhandled.push(message(error)));

const routes: Record<string, (body: string) => unknown> = {
  '/postgres': async () => [
    await sql`select ${1}::int as one, ${'two'} as two`,
    await sql.unsafe('select $1::text as t', ['x']),
    await attempt(() => sql`select * from missing`),
    await sql.begin(
      async (tx) => tx`insert into notes ${tx({ body: 'from helper' })} returning body`,
    ),
  ],
  '/pg': async () => [
    (await pool.query('select $1::int as one', [1])).rows,
    (await pool.query({ text: 'select 2 as two' })).rowCount,
    await attempt(() => pool.query('select * from missing')),
    await new Promise((resolve) =>
      pool.query('select 3 as three', (error: unknown, result: { rows: unknown }) =>
        resolve([error, result.rows]),
      ),
    ),
    await (async () => {
      const client = await pool.connect();
      try {
        return [
          (await client.query('select $1::text as t', ['direct'])).rows,
          await attempt(() => client.query('broken')),
        ];
      } finally {
        client.release();
      }
    })(),
  ],
  '/cursors': async () => {
    const seen: unknown[] = [];
    for await (const rows of sql`select n from generate_series(1, 5) n`.cursor(2))
      seen.push(rows.length);
    await sql`select n from generate_series(1, 4) n`.cursor(3, (rows) => {
      seen.push(rows.length);
    });
    seen.push(await attempt(() => sql`select 1 / 0`.cursor(1, () => undefined)));
    const client = await pool.connect();
    for (const text of ['select 6 as six', 'select * from missing_query'])
      seen.push(
        await new Promise((resolve) => {
          const query = new pg.Query(text);
          const rows: unknown[] = [];
          query.on('row', (row: unknown) => rows.push(row));
          query.on('end', () => resolve(rows));
          query.on('error', (error: unknown) => resolve(message(error)));
          client.query(query);
        }),
      );
    await client.query('create temp table written (n int)');
    await new Promise((resolve) => {
      const query = new pg.Query('insert into written values (1), (2)');
      query.on('end', resolve);
      client.query(query);
    });
    for (const text of ['select generate_series(1, 5) n', 'select 1 / $1::int as n']) {
      const cursor = client.query(new Cursor(text, text.includes('$1') ? [0] : []));
      seen.push(
        await attempt(async () => [(await cursor.read(2)).length, (await cursor.read(9)).length]),
      );
      await cursor.close();
      const stream = client.query(
        new QueryStream(text, text.includes('$1') ? [0] : [], { batchSize: 2 }),
      );
      seen.push(
        await attempt(async () => {
          let count = 0;
          for await (const _ of stream) count += 1;
          return count;
        }),
      );
    }
    // One that is closed early, as a page that only shows the start of a list does.
    const early = client.query(new Cursor('select generate_series(1, 500) n'));
    seen.push((await early.read(3)).length);
    await early.close();
    seen.push((await client.query('select 7 as seven')).rows);
    await client.query('drop table written');
    client.release();
    return seen;
  },
  '/raw-email': async () => {
    const raw =
      'From: a@test.dev\r\nTo: b@test.dev,\r\n c@test.dev\r\nSubject: Written\r\n\r\nHello';
    await mail.sendMail({ envelope: { from: 'a@test.dev', to: 'b@test.dev' }, raw });
  },
  // Which continuation runs first must not depend on the SDK.
  '/order': async () => {
    const order: string[] = [];
    const client = await pool.connect();
    const first = client.query('select 1').then(() => order.push('pg'));
    const second = client.query('select 2').then(() => order.push('pg 2'));
    await Promise.all([first, second]);
    client.release();
    const send = mail
      .sendMail({ to: 'a@test.dev', subject: 's', text: 't' })
      .then(() => order.push('mail'));
    const tick = new Promise<void>((resolve) =>
      setImmediate(() => setImmediate(() => setImmediate(() => setImmediate(resolve)))),
    ).then(() => order.push('immediate'));
    await Promise.all([send, tick]);
    return order;
  },
  '/unhandled': async () => {
    unhandled = [];
    const client = await pool.connect();
    void client.query('select * from missing_a');
    void sql`select * from missing_b`.execute();
    void brokenMail.sendMail({ to: 'a@test.dev', subject: 's' });
    void fetch(nowhere);
    await new Promise((resolve) => setTimeout(resolve, 400));
    client.release();
    return unhandled.toSorted();
  },
  '/fetch': async () => [
    await (await fetch(`${outside()}/ok?token=plain-secret-2`)).json(),
    (await fetch(`${outside()}/fail`)).status,
    await attempt(() => fetch(nowhere)),
    await new Promise((resolve) =>
      http.get(`${outside()}/legacy`, (response) =>
        response.resume().on('end', () => resolve(response.statusCode)),
      ),
    ),
  ],
  '/mail': async () => {
    const info = await mail.sendMail({
      from: { name: 'App', address: 'app@test.dev' },
      to: ['a@test.dev', 'b@test.dev'],
      subject: 'Hello',
      html: '<a href="https://app.dev/join/abcdefghijklmnopqrstuvwxyz0123">Join</a>',
      text: 'Hi',
    });
    return [
      info.envelope,
      await attempt(() => brokenMail.sendMail({ to: 'a@test.dev', subject: 'x' })),
    ];
  },
  '/mails': async () => {
    const message = { subject: 'One', to: 'first@test.dev' };
    await mail.sendMail(message);
    message.to = 'second@test.dev';
    await mail.sendMail(message);
    const order = { total: 1 };
    step('Price', order, () => (order.total = 5));
    return 'sent';
  },
  '/moved': async () => {
    const response = await fetch(`${outside()}/redirects`);
    return [response.status, await response.json()];
  },
  '/half': () =>
    new Promise((resolve) =>
      http.get(`${outside()}/breaks`, (response) =>
        response.resume().on('error', (error) => resolve(message(error))),
      ),
    ),
  '/form': async () => {
    const form = new FormData();
    form.set('password', 'plain-secret-9');
    form.set('note', 'readable');
    return (await fetch(`${outside()}/upload`, { body: form, method: 'POST' })).status;
  },
  '/queue': async (body) => (await queue.add(body, {}, { attempts: 3 })).name,
  '/step': async () => [
    step('Add up', { a: 1 }, () => 2),
    await step('Later', async () => sql`select 5 as five`),
    await attempt(() =>
      step('Breaks', { password: 'plain-secret-3' }, () => {
        throw new TypeError('bad sum');
      }),
    ),
  ],
  '/invite': async (body) => {
    const job = await queue.add(
      'send-invite',
      JSON.parse(body),
      body.includes('retry') ? { attempts: 2, backoff: 3_600_000 } : { attempts: 1 },
    );
    return job.name;
  },
  '/bulk': async () =>
    (
      await queue.addBulk([
        { name: 'one', data: {} },
        { name: 'two', data: {} },
      ])
    ).map((job) => job.name),
  '/spreads': async () => {
    const flow = await flows.add({
      name: 'parent',
      queueName: 'later',
      children: [{ name: 'child', data: { a: 1 }, queueName: 'later' }],
    });
    // Older versions have only the second way.
    const repeated =
      typeof later.upsertJobScheduler === 'function'
        ? await later.upsertJobScheduler('daily', { every: 3_600_000 }, { name: 'repeated' })
        : await later.add('repeated', {}, { repeat: { every: 3_600_000 } } as object);
    return [
      (await later.add('single', { a: 1 })).name,
      (await later.addBulk([{ name: 'bulk', data: {} }])).map((job) => job.name),
      [flow.job.name, flow.children?.map(({ job }) => job.name)],
      repeated?.name,
      await attempt(async () => (await undici.request(`${outside()}/undici`)).statusCode),
      await attempt(async () => (await undici.fetch(`${outside()}/undici-fetch`)).status),
      await attempt(async () => (await keptFetch(`${outside()}/kept`)).status),
    ];
  },
  '/later': async () =>
    Object.values(await later.getJobCounts()).reduce((sum, count) => sum + count, 0),
  '/hides': async () => {
    try {
      JSON.parse('{bad');
    } catch {}
    try {
      throw new RangeError('No seats left');
    } catch {
      return 'All good';
    }
  },
  '/secrets': async (body) => {
    console.log(`Signing in with password=plain-secret-4 and Bearer plain-secret-token-5`);
    await sql`select ${'hunter-secret-6'}::text as password`;
    await sql.unsafe('select 1 from people where password = $1', ['plain-secret-7']);
    await sql.unsafe('insert into people (email, password) values ($1, $2)', [
      'a@test.dev',
      'plain-secret-8',
    ]);
    return body.length;
  },
  '/fix': () => ((broken = false), 'fixed'),
  '/outcomes': () => outcomes,
  '/crash': () => {
    throw new Error('Route broke');
  },
};

await sql`create table if not exists notes (id serial primary key, body text)`;
await sql`create table if not exists people (email text, password text)`;
const server = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => (body += chunk));
  request.on('end', async () => {
    try {
      const result = await routes[(request.url ?? '/').split('?')[0] ?? '']?.(body);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(result ?? null));
    } catch (error) {
      response.statusCode = 500;
      response.end(message(error));
    }
  });
});
server.listen(0, '127.0.0.1', () =>
  process.stdout.write(`ready ${(server.address() as { port: number }).port}\n`),
);
