import { replay } from '@replayground/test';
import { defineConfig } from '@replayground/sdk';
import { test, vi } from 'vitest';

// The first test loads the whole app, which takes longer than 5 seconds on a busy computer.
vi.setConfig({ testTimeout: 30_000 });
const database = process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test';
const config = defineConfig({
  handlers: { email: async (job) => (await import('../open.ts')).sendInvite(job) },
  test: { database, env: { APP_DATABASE_URL: database } },
});
for (const time of [1, 2])
  test(`Send invite, time ${time}`, () =>
    replay(config, {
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
    }));
