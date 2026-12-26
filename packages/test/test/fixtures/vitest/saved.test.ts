import { replay } from '@replayground/test';
import { defineConfig } from '@replayground/sdk';
import { expect, test, vi } from 'vitest';

// The first test loads the whole app, which takes longer than 5 seconds on a busy computer.
vi.setConfig({ testTimeout: 30_000 });
const database = process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test';
const config = defineConfig({
  handlers: { email: async (job) => (await import('../handler.ts')).sendInvite(job) },
  test: { database, env: { APP_DATABASE_URL: database } },
});
const answer = (method: string, url: string) => ({
  body: '{}',
  headers: {},
  method,
  statusCode: 200,
  url,
});

test('runs in the pool that was asked for', async () => {
  const { isMainThread } = await import('node:worker_threads');
  expect(isMainThread).toBe(process.env['EXPECT_THREADS'] !== '1');
});
for (const time of [1, 2])
  test(`Send invite, time ${time}`, () =>
    replay(config, {
      answers: [
        answer('POST', 'https://api.pay.test/v1/seats'),
        answer('GET', 'http://api.names.test/check?x=1'),
      ],
      expect: {
        calls: ['POST api.pay.test/v1/seats', 'GET api.names.test/check'],
        emails: [{ subject: 'Join Acme', to: 'omer@acme.test' }],
        queued: ['Write audit'],
        writes: ['Added to sent, 1 row'],
      },
      job: { data: { inviteId: 7 }, name: 'send-invite' },
      queue: 'email',
      rows: {
        'kept.teams': [{ id: 1, name: 'Acme', secret_a: '[masked]' }],
        'kept.invites': [{ email: 'omer@acme.test', id: 7, team_id: 1 }],
        'kept.sent': [{ id: 1, invite_id: 7 }],
      },
    }));
