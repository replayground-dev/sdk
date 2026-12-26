import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import postgres from 'postgres';
import { FakeServer, startApp, until } from './helpers.ts';

const sql = postgres(
  process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test',
  { max: 1, onnotice: () => undefined },
);
before(() =>
  sql.unsafe(`drop table if exists reserved_notes; create table reserved_notes (id int, body text);
    insert into reserved_notes values (1, 'whole')`),
);
after(async () => {
  await sql`drop table reserved_notes`;
  await sql.end();
});

async function ask(path: string, env: Record<string, string>) {
  const server = new FakeServer();
  const app = await startApp('reserve.mjs', { env, server: await server.listen() }).catch(
    (error: unknown) => {
      server.close();
      throw error;
    },
  );
  try {
    const answer = await fetch(`http://127.0.0.1:${app.port}${path}`);
    assert.deepEqual(await answer.json(), [{ id: 1 }]);
    const query = await until(
      () => server.all('query').find(({ sql: text }) => text?.includes('reserved_notes')),
      'the query',
    );
    const reads = [
      { params: [1], sql: query.sql ?? '' },
      { params: [], sql: 'select id from reserved_notes union all select 2' },
    ];
    server.send({ reads, requestId: 'r', type: 'rows' });
    const rows = await until(() => server.rows.get('r'), 'the rows');
    assert.equal((await fetch(`http://127.0.0.1:${app.port}${path}`)).status, 200);
    return { rows, unread: server.unread.get('r') };
  } finally {
    await app.stop();
    server.close();
  }
}
// Versions before 3.4 cannot reserve a connection.
const skip = 'reserve' in sql ? false : 'this version has no reserve()';
const union = 'select id from reserved_notes union all select 2';

for (const FORMAT of ['esm', 'cjs'])
  for (const path of ['/reserve', '/begin'])
    test(
      `reads the rows of an app that only uses ${path.slice(1)}, as ${FORMAT}`,
      { skip: path === '/reserve' && skip },
      async () => {
        assert.deepEqual(await ask(path, { FORMAT }), {
          rows: { reserved_notes: [{ body: 'whole', id: 1 }] },
          unread: [union],
        });
      },
    );

test(
  'says so when it cannot tell which database a reserved connection belongs to',
  { skip },
  async () => {
    const { rows, unread } = await ask('/reserve', { OTHER: '1' });
    assert.deepEqual(rows, {});
    assert.equal(unread?.length, 2);
  },
);
