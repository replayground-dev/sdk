// The app loads the very file that `replay` uses to fill the rows, as apps in CommonJS do.
import { createRequire } from 'node:module';
import { test } from 'node:test';
import type { default as Postgres } from 'postgres';
import { replay } from '@replayground/test';
import { defineConfig } from '@replayground/sdk';

const database = process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test';
const config = defineConfig({
  handlers: {
    email: async ({ data }) => {
      const postgres = createRequire(import.meta.url)('postgres') as typeof Postgres;
      const sql = postgres(database, { max: 1 });
      await sql`insert into apps.sent (invite_id) values (${data.inviteId})`;
      await sql.end();
    },
  },
  test: { database },
});
test('Send invite', () =>
  replay(config, {
    expect: { writes: ['Added to sent, 1 row'] },
    job: { data: { inviteId: 7 }, name: 'send-invite' },
    queue: 'email',
    rows: {
      'apps.teams': [{ id: 1, name: 'Acme' }],
      'apps.invites': [{ email: 'omer@acme.test', id: 7, team_id: 1 }],
      'apps.sent': [],
    },
  }));
