import assert from 'node:assert/strict';
import { test } from 'node:test';
import { replay, type Expected } from '@replayground/test';
import { defineConfig } from '@replayground/sdk';

const database = process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test';
const config = defineConfig({
  handlers: { email: async (job) => (await import('./handler.ts')).sendInvite(job) },
  test: { database, env: { APP_DATABASE_URL: database } },
});

for (const time of [1, 2])
  test(`Send invite, time ${time}`, () =>
    replay(config, {
      answers: [
        {
          body: '{}',
          headers: {},
          method: 'POST',
          statusCode: 200,
          url: 'https://api.pay.test/v1/seats',
        },
        {
          body: 'ok',
          headers: {},
          method: 'GET',
          statusCode: 200,
          url: 'http://api.names.test/check?x=1',
        },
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

const quiet = defineConfig({
  handlers: { quiet: async () => void (await fetch('https://api.pay.test/v1/seats')) },
});
const quietly = (expect: Partial<Expected>): Promise<void> =>
  replay(quiet, {
    answers: [
      {
        body: '{}',
        headers: {},
        method: 'GET',
        statusCode: 200,
        url: 'https://api.pay.test/v1/seats',
      },
    ],
    expect,
    job: { data: {}, name: 'quiet' },
    queue: 'quiet',
  });
test('compares only the kinds that are given', async () => {
  await quietly({});
  await quietly({ emails: [], writes: [] });
  await quietly({ calls: ['GET api.pay.test/v1/seats'] });
  await assert.rejects(quietly({ calls: [] }), /api\.pay\.test/u);
  await assert.rejects(quietly({ emails: [{ subject: 'Hi', to: 'a@b.c' }] }), /Hi/u);
});

const mails = defineConfig({
  handlers: {
    mail: async ({ data }) => {
      const { default: nodemailer } = await import('nodemailer');
      const mail = nodemailer.createTransport({ host: '127.0.0.1', port: 1 });
      await mail.sendMail({ subject: 'Welcome', to: 'dana@acme.test', ...data });
    },
  },
});
const mailed = (data: object, contains?: readonly string[]): Promise<void> =>
  replay(mails, {
    expect: {
      emails: [
        {
          subject: 'Welcome',
          to: 'dana@acme.test',
          ...(contains === undefined ? {} : { contains }),
        },
      ],
    },
    job: { data, name: 'mail' },
    queue: 'mail',
  });
test('looks for texts in an email', async () => {
  await mailed({ text: 'Hi' });
  await mailed({ text: 'Hi  Dana,\n\nyour team\tis Acme.' }, ['Hi Dana, your team', 'is\nAcme.']);
  const html =
    '<head><style>p { color: red }</style></head><p>Hi <b>Da</b>na!</p><p>Tom &amp; Noa&nbsp;joined</p>';
  await mailed({ html }, ['Hi Dana! Tom & Noa joined']);
  await assert.rejects(mailed({ html }, ['color']), /"color"/u);
  // The plain text is what counts when there is one.
  await assert.rejects(mailed({ html, text: 'Hi' }, ['Tom & Noa']), /"Tom & Noa"/u);
  await assert.rejects(
    mailed({ text: 'Hi Dana' }, ['Hi', 'Bye Dana']),
    ({ message }: Error) => message.includes('"Bye Dana"') && !message.includes('"Hi"'),
  );
  await mailed({ text: 'Hi' }, []);
});
