import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Queue } from 'bullmq';
import pg from 'pg';
import { FakeServer, startApp, until } from './helpers.ts';

const db = new pg.Client({
  connectionString: process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test',
});
const redis = new URL(process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:56380');
const server = new FakeServer();
let port = 0;
before(async () => {
  port = await server.listen();
  await db.connect();
});
after(async () => {
  await db.end();
  server.close();
});

for (const driver of ['pg', 'postgres'])
  for (const kind of ['job', 'request'] as const)
    test(`undoes what a replayed ${kind} changed with ${driver}`, async () => {
      const table = `undo_${driver}_${kind}_${process.pid}`;
      await db.query(
        `create table ${table} (id int generated always as identity primary key, n int); insert into ${table} (n) values (1)`,
      );
      const rows = async (): Promise<unknown> =>
        (await db.query(`select id, n from ${table} order by id`)).rows;
      const env = { DRIVER: driver, QUEUE_NAME: table, TABLE: table };
      let app = await startApp('undo.ts', { env, server: port });
      const own = () =>
        server
          .all(kind)
          .filter(({ job, url }) => (kind === 'job' ? job?.queue === table : url === `/${table}`));
      try {
        await until(() => server.connected, 'the app to connect');
        await fetch(`http://127.0.0.1:${app.port}/${kind === 'job' ? 'job' : table}`);
        const first = await until(() => own()[0], 'the first run');
        assert.equal(server.changes.size, 0, 'normal traffic is never read');
        // The developer saves a fix, so the replay is the first thing the new process does.
        await app.stop();
        await until(() => !server.connected, 'the old app to leave');
        app = await startApp('undo.ts', {
          env: { ...env, PORT: String(app.port) },
          server: port,
        });
        await until(() => server.connected, 'the new app to connect');
        const then = await rows();
        const commandId = table;
        server.send({
          command:
            kind === 'job'
              ? { commandId, hold: [], job: first.job!, kind, track: true }
              : {
                  commandId,
                  hold: [],
                  kind,
                  method: 'GET',
                  port: app.port,
                  sealed: first.sealed!,
                  track: true,
                  url: `/${table}`,
                },
          type: 'replay',
        });
        const second = await until(
          () => own()[1] ?? server.results.find((one) => one.commandId === table && !one.ok),
          'the replay',
        );
        assert.ok('status' in second, JSON.stringify(second));
        assert.equal(second.status, 'ok', second.error?.message);
        const changes = await until(() => server.changes.get(second.id), 'the changes');
        assert.deepEqual(changes.rows, [
          { change: 'updated', key: '1', table },
          { change: 'added', key: '3', table },
        ]);
        assert.notDeepEqual(await rows(), then);
        assert.ok(changes.sealed);
        server.send({ commandId: `${table}-undo`, sealed: changes.sealed, type: 'undo' });
        const result = await until(
          () => server.results.find((one) => one.commandId === `${table}-undo`),
          'the undo',
        );
        assert.deepEqual(result, { commandId: `${table}-undo`, ok: true });
        assert.deepEqual(await rows(), then);
      } finally {
        server.changes.clear();
        await app.stop();
        await db.query(`drop table ${table}`);
        const queue = new Queue(table, {
          connection: { host: redis.hostname, port: Number(redis.port) },
        });
        await queue.obliterate({ force: true });
        await queue.close();
      }
    });
