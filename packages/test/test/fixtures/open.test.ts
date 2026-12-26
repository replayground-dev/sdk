import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { replay } from '@replayground/test';
import { defineConfig } from '@replayground/sdk';

const database = process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test';
const config = defineConfig({
  handlers: { email: async (job) => (await import('./open.ts')).sendInvite(job) },
  test: { database, env: { APP_DATABASE_URL: database } },
});
after(async () => {
  // The app's own connection still has to work after the last replay.
  const { pool } = await import('./open.ts');
  assert.equal((await pool.query('select 1 as one')).rows[0].one, 1);
  console.log('cleaned up');
});

for (const time of [1, 2])
  test(`Send invite, time ${time}`, async () => {
    await replay(config, {
      expect: {
        writes: [process.env['BROKEN'] === '2' ? 'Added to other, 1 row' : 'Added to sent, 1 row'],
      },
      job: { data: { inviteId: 7 }, name: 'send-invite' },
      queue: 'email',
      rows: {
        'apps.teams': [{ id: 1, name: 'Acme' }],
        'apps.invites': [{ email: 'omer@acme.test', id: 7, team_id: 1 }],
        'apps.sent': [],
      },
    });
    const { pool } = await import('./open.ts');
    await new Promise((resolve) => setTimeout(resolve, 50).unref());
    assert.equal((await pool.query('select * from apps.sent')).rowCount, 1);
  });
test('a later test of the same file still runs to its end', async () => {
  await new Promise((resolve) => setTimeout(resolve, 100));
});
