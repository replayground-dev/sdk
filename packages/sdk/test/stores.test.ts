import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { StepEvent } from '@replayground/protocol';
import { FakeServer, startApp, until, type App } from './helpers.ts';

const server = new FakeServer();
let app: App;
let plain: App;
async function read(path: string, from: App = app): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${from.port}${path}`);
  const body = await response.text();
  // Two apps that fail in the same way would look like a success.
  assert.equal(response.status, 200, body);
  return body;
}

/** The steps of the latest request for this path, in order. */
async function run(path: string): Promise<StepEvent[]> {
  await read(path);
  const request = await until(
    () => server.all('request').findLast((step) => step.url === path),
    `${path} to arrive`,
  );
  const steps = (): StepEvent[] =>
    [...server.steps.values()].filter(
      (step) => step.contextId === request.contextId && step !== request,
    );
  await until(() => steps().every(({ status }) => status !== 'running'), `${path} to finish`);
  return steps();
}
const short = ({ sql, status }: StepEvent): string => `${status} ${sql}`;

before(async () => {
  const port = await server.listen();
  // One after the other, so that `after` can stop the first when the second does not start.
  app = await startApp('stores.ts', { env: { TEST_PREFIX: `on${process.pid}` }, server: port });
  plain = await startApp('stores.ts', { env: { TEST_PREFIX: `off${process.pid}` } });
  await until(() => server.connected, 'the SDK to connect');
});
after(async () => {
  await Promise.all([app?.stop(), plain?.stop()]);
  server.close();
});

for (const path of [
  '/mysql',
  '/mysql-order',
  '/mysql-unhandled',
  '/mysql-secrets',
  '/crowded?name=x',
  '/redis',
  '/less-usual',
  '/redis-order',
  '/redis-unhandled',
  '/node-redis',
  '/shared',
]) {
  test(`${path} gives the app the same result with and without the SDK`, async () => {
    const clean = (text: string): unknown =>
      JSON.parse(text.replaceAll(/\bo(?:n|ff)\d+/gu, 'prefix'));
    const expected = clean(await read(path, plain));
    assert.notEqual(expected, null);
    assert.deepEqual(clean(await read(path)), expected);
  });
}

test('captures mysql2 queries of every kind once, with values, rows and errors', async () => {
  const steps = await run('/mysql');
  assert.deepEqual(
    steps.map((step) => `${step.status} ${step.sql} ${step.params?.join()} ${step.rows}`),
    [
      'ok START TRANSACTION  0',
      'ok insert into `notes` set ? {\n  "body": "from object"\n} 1',
      'ok ROLLBACK  0',
      'ok select ? as one, ? as two 1,two 1',
      'ok select ? as three 3 1',
      'ok select :a as named {\n  "a": "n"\n} 1',
      'ok select 4 as four, 5 as five  1',
      'failed select * from missing  0',
      'failed select * from missing_too  0',
      'failed select ? null 0',
      'ok select 6 as six  1',
      'ok select 7 as seven  1',
      'ok select 8 as eight union all select 9  2',
      'failed select * from missing_event  0',
    ],
  );
  assert.equal(steps[1]?.title, 'Added to notes');
  assert.equal(steps[1]?.write, true);
  assert.equal(steps[7]?.error?.code, 'ER_NO_SUCH_TABLE');
});

test('captures raw Redis commands once, and names searches and queries without a table', async () => {
  const steps = await run('/less-usual');
  assert.equal(steps.length, 4, steps.map(short).join());
  assert.match(steps[0]?.title ?? '', /^Searched Redis for .*scan\*$/u);
  assert.match(steps[1]?.sql ?? '', /^SET /u);
  assert.match(steps[2]?.sql ?? '', /^GET /u);
  assert.match(steps[3]?.title ?? '', /\? \+ 1/u);
});

for (const path of ['/mysql-unhandled', '/redis-unhandled'])
  test(`${path} files an error that nobody caught under the request that caused it`, async () => {
    // The connection was opened by an earlier request.
    await read('/mysql');
    await read('/redis');
    const seen = JSON.parse(await read(path)) as string[];
    const steps = await run(path);
    const uncaught = (): string[] =>
      [...server.steps.values()].flatMap(({ contextId, error, uncaught: is }) =>
        is === true && contextId === steps[0]?.contextId ? [error?.message ?? ''] : [],
      );
    await until(() => uncaught().length >= seen.length, 'the uncaught errors');
    assert.equal(uncaught().length, seen.length);
    for (const text of uncaught())
      assert.ok(
        seen.some((line) => line.includes(text)),
        text,
      );
  });

test('files a query under the request that made it, even after waiting for a connection', async () => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  await Promise.all(names.map((name) => read(`/crowded?name=${name}`)));
  for (const name of names) {
    const request = await until(
      () => server.all('request').find(({ url }) => url === `/crowded?name=${name}`),
      `request ${name}`,
    );
    const steps = await until(() => {
      const found = server.all('query').filter(({ contextId }) => contextId === request.contextId);
      return found.length >= 4 && found;
    }, `the queries of ${name}`);
    assert.deepEqual(
      steps.map(({ params }) => params),
      [[name], [name], [name], [name]],
    );
  }
});

test('captures ioredis commands, pipelines, transactions and scripts', async () => {
  const steps = await run('/redis');
  const lines = steps.map((step) => short(step).replaceAll(/on\d+-app:/gu, ''));
  assert.deepEqual(lines, [
    'ok SET name Dana EX 60',
    'ok GET name',
    'ok GET name',
    'ok GET nothing',
    'ok HSET hash email a@test.dev role admin',
    'ok HGETALL hash',
    'failed INCR name',
    'ok GET name',
    'ok SET a 1',
    'ok INCR a',
    'failed LPUSH name x',
    'ok SET b 1',
    'ok INCR b',
    'ok EXEC',
    'ok EVALSHA script 1 c 21',
    'ok DEL hash a b',
  ]);
  assert.ok(steps.every(({ layer, kind }) => layer === 'database' && kind === 'query'));
  assert.match(steps[0]?.title ?? '', /^Saved on\d+-app:name$/u);
  assert.equal(steps[1]?.response, 'Dana');
  assert.deepEqual(JSON.parse(steps[5]?.response ?? ''), { email: 'a@test.dev', role: 'admin' });
  assert.equal(steps[1]?.write, false);
  assert.equal(steps[0]?.write, true);
  assert.match(steps[6]?.error?.message ?? '', /not an integer/u);
});

test('captures node-redis commands and transactions', async () => {
  const steps = await run('/node-redis');
  assert.deepEqual(
    steps.map((step) => short(step).replaceAll(/on\d+-app:/gu, '')),
    [
      'ok SET n Noa EX 60',
      'ok GET n',
      'ok HSET nh email a@test.dev',
      'ok HGETALL nh',
      'failed INCR n',
      'ok SET m 1',
      'ok INCR m',
      'ok DEL nh m',
    ],
  );
});

test('leaves out the Redis commands of BullMQ, also on a shared connection', async () => {
  const steps = await run('/shared');
  assert.deepEqual(
    steps.filter(({ kind }) => kind === 'query').map((step) => short(step).split(' ')[1]),
    ['SET', 'GET', 'EXEC'],
  );
  assert.equal(steps.filter(({ kind }) => kind === 'enqueue').length, 2);
});

test('masks values in MySQL and Redis', async () => {
  const sql = await run('/mysql-secrets');
  assert.equal(sql.length, 6);
  assert.match(sql[0]?.params?.[0] ?? '', /b@test\.dev/u);
  assert.match(sql[1]?.sql ?? '', /'c@test\.dev', ?'\[masked\]'/u);
  assert.deepEqual(sql[3]?.params, ['[masked]', 'a@test.dev']);
  const redis = await run('/redis-secrets');
  assert.equal(redis.length, 11);
  assert.match(redis[4]?.sql ?? '', /email a@test\.dev password \[masked\]/u);
  assert.match(redis[9]?.sql ?? '', /fine session:9 \[masked\]/u);
  assert.deepEqual([...new Set(server.raw.match(/plain-secret[\w-]*/gu) ?? [])], []);
});
