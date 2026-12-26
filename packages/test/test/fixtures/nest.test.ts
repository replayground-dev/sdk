import { test } from 'node:test';
import { NestFactory } from '@nestjs/core';
import { replay } from '@replayground/test';
import { defineConfig } from '@replayground/sdk';

const database = process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test';
const config = defineConfig({
  handlers: {
    email: async (job, app) => app.get((await import('./nest-app.ts')).EmailProcessor).process(job),
  },
  test: {
    database,
    env: { APP_DATABASE_URL: database },
    setup: async () =>
      NestFactory.createApplicationContext((await import('./nest-app.ts')).AppModule, {
        logger: false,
      }),
  },
});

for (const time of [1, 2])
  test(`Send invite, time ${time}`, () =>
    replay(config, {
      expect: { calls: [], emails: [], queued: [], writes: ['Added to sent, 1 row'] },
      job: { data: { inviteId: 7 }, name: 'send-invite' },
      queue: 'email',
      rows: {
        'apps.teams': [{ id: 1, name: 'Acme' }],
        'apps.invites': [{ email: 'omer@acme.test', id: 7, team_id: 1 }],
        'apps.sent': [],
      },
    }));
