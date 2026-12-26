import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Queue } from 'bullmq';
import mysql from 'mysql2/promise';
import postgres from 'postgres';
import { FakeServer, startApp, until } from './helpers.ts';

const redis = new URL(process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:56380');
const connection = { host: redis.hostname, port: Number(redis.port) };
const sql = postgres(
  process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test',
  { max: 1, onnotice: () => undefined },
);
const maria = mysql.createPool({
  allowPublicKeyRetrieval: true,
  connectionLimit: 1,
  uri: process.env['TEST_MYSQL_URL'] ?? 'mysql://test:test@127.0.0.1:53306/test',
});
after(async () => {
  await sql`drop table if exists restarted`;
  await maria.query('drop table if exists restarted');
  await Promise.all([sql.end(), maria.end()]);
});

/** Lets the job fail, restarts the worker, and asks for the rows before the replay. */
async function restarted(driver: string, isQuiet: boolean) {
  const name = `restart-${process.pid}-${driver}-${isQuiet}`;
  for (const text of [
    'drop table if exists restarted',
    'create table restarted (id int, body text)',
    "insert into restarted values (1, 'before')",
  ])
    await (driver === 'mysql2' ? maria.query(text) : sql.unsafe(text));
  const connections = async (): Promise<number> =>
    (await sql`select from pg_stat_activity where application_name = ${name}`).length;
  const queue = new Queue(name, { connection });
  const server = new FakeServer();
  const port = await server.listen();
  const env = { DRIVER: driver, QUEUE_NAME: name };
  const apps = [await startApp('restart.ts', { env: { ...env, BROKEN: '1' }, server: port })];
  try {
    await until(() => server.connected, 'the first worker');
    await queue.add('change', {});
    const failed = await until(
      () => server.all('job').find(({ status }) => status !== 'ok' && status !== 'running'),
      'the failure',
    );
    const read = await until(
      () => server.all('query').find(({ sql: text }) => text?.includes('restarted')),
      'the query',
    );
    await apps[0]?.stop();
    const known = server.steps.size;
    const old = new Set(server.processes.keys());
    apps.push(
      await startApp('restart.ts', {
        env: { ...env, QUIET: isQuiet ? '1' : '0' },
        server: port,
      }),
    );
    await until(() => [...server.processes.keys()].some((id) => !old.has(id)), 'the new worker');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const opened = await connections();
    const params = driver === 'mysql2' ? ['1'] : [1];
    server.send({ reads: [{ params, sql: read.sql ?? '' }], requestId: 'r', type: 'rows' });
    const rows = await until(() => server.rows.get('r'), 'the rows');
    assert.equal(server.steps.size, known, 'queries of the startup are not recorded');
    const afterwards = await connections();

    assert.ok(failed.job);
    server.send({
      command: { attempt: 1, commandId: 'again', job: failed.job, kind: 'job' },
      type: 'replay',
    });
    await until(
      () => server.all('job').some(({ status }) => status === 'ok'),
      'the replay to finish',
    );
    return {
      afterwards,
      notReady: server.notReady.has('r'),
      opened,
      rows,
      sql: read.sql,
      unread: server.unread.get('r'),
    };
  } finally {
    for (const app of apps) await app.stop();
    server.close();
    await queue.obliterate({ force: true });
    await queue.close();
  }
}

for (const driver of ['postgres', 'pg'])
  test(`a worker that restarted with ${driver} still has the rows from before the replay`, async () => {
    const found = await restarted(driver, false);
    assert.deepEqual(found.rows, { restarted: [{ body: 'before', id: 1 }] });
    assert.deepEqual([found.notReady, found.unread], [false, undefined]);
    // The app has one connection. Nothing is opened before a question, or left open after it.
    assert.deepEqual([found.opened, found.afterwards], [1, 1]);
  });
for (const driver of ['postgres', 'pg'])
  test(`a worker with ${driver} that has no connection yet says so`, async () => {
    const found = await restarted(driver, true);
    assert.deepEqual([found.rows, found.notReady, found.unread], [{}, true, [found.sql]]);
    assert.deepEqual([found.opened, found.afterwards], [0, 0]);
  });
test('a worker that only has MySQL says that it cannot read the rows', async () => {
  const found = await restarted('mysql2', false);
  assert.deepEqual([found.rows, found.notReady, found.unread], [{}, true, [found.sql]]);
});
