# @replayground/test

Runs a job that Replayground saved as a test. It works with Vitest, in the `forks` and `threads` pools, and with `node:test`.

```sh
npm install --save-dev @replayground/test
```

```ts
import { replay } from '@replayground/test';
import { test } from 'vitest';
import config from '../replayground.config';

test('Send invite', () =>
  replay(config, {
    queue: 'email',
    job: { name: 'send-invite', data: { inviteId: 7 } },
    rows: { invites: [{ id: 7, email: 'dana@acme.test' }] },
    expect: {
      emails: [{ to: 'dana@acme.test', subject: 'Join Acme' }],
      writes: ['Updated invites, 1 row'],
    },
  }));
```

`replay` puts the rows in your test database, runs your handler with the job's data and compares what it did.

- **It empties the tables in `rows` first.** So it runs only on a Postgres database with the word `test` in its name, such as `myapp_test`.
- Emails, calls to other services and new jobs are held back. Calls get the recorded `answers`.
- An expected email may also have `contains`, a list of texts such as `['Hi Dana', 'Acme']`. Each one has to be in the plain text of the email, or in its HTML without the tags when it has no plain text. Differences in white space do not count.
- Connections and timers that your app leaves open do not keep the test running.
- The first test of a file loads your app. Vitest gives each test 5 seconds, so raise its `testTimeout` when a large app needs longer.
- Only the kinds in `expect` are compared: `writes`, `emails`, `queued` and `calls`. An empty list means that none may happen. An empty `expect` only checks that the handler does not throw.
- MySQL and Redis are not filled or emptied. A handler that uses them reaches the real ones, so point them at test servers in `test.env`.

The handler and the database come from your config:

```ts
import { defineConfig } from '@replayground/sdk';

const database = 'postgres://localhost:5432/myapp_test';

export default defineConfig({
  handlers: { email: async (job) => (await import('./src/jobs/email.js')).handle(job) },
  test: { database, env: { DATABASE_URL: database } },
});
```

Import your code inside the handler, as above. Libraries that load before `replay` runs are not watched, so their writes would be missing.

The `postgres` or `pg` package is looked up from the files that the handler imports, then from the config, the test and the current folder. So a test also runs from the root of a monorepo.

## NestJS

Start the app in `test.setup`. It runs once for each test file, and handlers get its result as their second argument.

```ts
import { defineConfig } from '@replayground/sdk';
import { NestFactory } from '@nestjs/core';

const database = 'postgres://localhost:5432/myapp_test';

export default defineConfig({
  handlers: {
    email: async (job, app) =>
      app.get((await import('./src/email.processor.js')).EmailProcessor).process(job),
  },
  test: {
    database,
    env: { DATABASE_URL: database, REDIS_URL: 'redis://localhost:6380' },
    setup: async () =>
      NestFactory.createApplicationContext((await import('./src/app.module.js')).AppModule),
  },
});
```

- What the app does while it starts is not counted as work of the job. Emails, new jobs and outside calls are held back there too, and a call to another service fails, because it has no recorded answer.
- BullMQ workers do not take jobs during a saved test, so the real jobs of your queue stay where they are.
- `setup` is not only for NestJS. Use it for any app that has to start before a job can run.

MIT licensed.
