import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Queue } from 'bullmq';
import { FakeServer, startApp, until, type App } from './helpers.ts';

const redis = new URL(process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:56380');
const connection = { host: redis.hostname, port: Number(redis.port) };
const server = new FakeServer();
let port = 0;
before(async () => void (port = await server.listen()));
after(() => server.close());

const cases: readonly (readonly [
  title: string,
  env: NodeJS.ProcessEnv,
  roles: readonly string[],
])[] = [
  ['in the same file as the queue', {}, ['both']],
  ['in a process of its own', {}, ['worker', 'web']],
  ['that is started later', { AUTORUN: 'false' }, ['both']],
  ['with a prefix', { QUEUE_PREFIX: `own${process.pid}` }, ['both']],
];
cases.forEach(([title, env, roles], index) => {
  test(`replays a job of a plain worker ${title}`, async () => {
    const name = `plain-${process.pid}-${index}`;
    const prefix = env['QUEUE_PREFIX'] ?? 'bull';
    const apps: App[] = [];
    try {
      for (const role of roles)
        apps.push(
          await startApp('worker.ts', {
            env: { ...env, QUEUE_NAME: name, ROLE: role },
            server: port,
          }),
        );
      await until(
        () =>
          [...server.processes.values()].some(({ queues }) => queues.includes(`${prefix}:${name}`)),
        'the worker to be known',
      );
      await fetch(`http://127.0.0.1:${apps.at(-1)?.port}/`);
      const attempts = () => server.all('job').filter(({ job }) => job?.queue === name);
      const first = await until(() => attempts()[0], 'the first attempt');
      assert.equal(first.status, 'failed');
      assert.ok(first.job);
      await until(
        () =>
          [...server.processes.values()].filter(({ pid }) =>
            apps.some(({ child }) => child.pid === pid),
          ).length === apps.length,
        'every process to connect',
      );
      server.send({ command: { commandId: name, job: first.job, kind: 'job' }, type: 'replay' });
      const second = await until(() => attempts()[1], 'the replayed attempt');
      assert.equal(second.status, 'ok');
      // A process without this worker cannot run it, and says so.
      const results = await until(() => {
        const own = server.results.filter(({ commandId }) => commandId === name);
        return own.length === roles.length && own;
      }, 'every process to answer');
      assert.equal(results.filter(({ ok }) => ok).length, 1);
    } finally {
      for (const app of apps) await app.stop();
      const queue = new Queue(name, { connection, prefix });
      await queue.obliterate({ force: true });
      await queue.close();
    }
  });
});

test('refuses to hold a job whose code runs in a process of its own', async () => {
  const name = `file-${process.pid}`;
  const app = await startApp('worker.ts', {
    env: { PROCESSOR: 'file', QUEUE_NAME: name },
    server: port,
  });
  try {
    await until(
      () => [...server.processes.values()].some(({ queues }) => queues.includes(`bull:${name}`)),
      'the worker',
    );
    await fetch(`http://127.0.0.1:${app.port}/`);
    const first = await until(
      () => server.all('job').find(({ job }) => job?.queue === name),
      'the first attempt',
    );
    assert.ok(first.job);
    server.send({
      command: { commandId: name, hold: [], job: first.job, kind: 'job' },
      type: 'replay',
    });
    const result = await until(
      () => server.results.find(({ commandId }) => commandId === name),
      'the answer',
    );
    assert.equal(result.ok, false);
    assert.match(result.message ?? '', /process of its own/u);
    assert.equal(server.all('job').filter(({ job }) => job?.queue === name).length, 1);
  } finally {
    await app.stop();
    const queue = new Queue(name, { connection });
    await queue.obliterate({ force: true });
    await queue.close();
  }
});

test('a replay that comes after the queue tried again by itself runs nothing', async () => {
  const name = `again-${process.pid}`;
  const app = await startApp('worker.ts', {
    env: { QUEUE_NAME: name, RETRY_IN: '400' },
    server: port,
  });
  const attempts = () => server.all('job').filter(({ job }) => job?.queue === name);
  const answer = (id: string) =>
    until(() => server.results.find(({ commandId }) => commandId === id), `the answer to ${id}`);
  const send = (commandId: string, attempt?: number): void => {
    const job = attempts()[0]?.job;
    assert.ok(job);
    server.send({
      command: { commandId, job, kind: 'job', ...(attempt === undefined ? {} : { attempt }) },
      type: 'replay',
    });
  };
  try {
    await until(
      () => [...server.processes.values()].some(({ queues }) => queues.includes(`bull:${name}`)),
      'the worker',
    );
    await fetch(`http://127.0.0.1:${app.port}/`);
    await until(() => attempts()[1], 'the attempt of the queue');
    send('late', 1);
    const late = await answer('late');
    assert.equal(late.ok, false);
    assert.match(late.message ?? '', /already ran this job again by itself/u);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(attempts().length, 2);
    // Someone who saw both attempts may still run it.
    send('seen', 2);
    assert.equal((await answer('seen')).ok, true);
    await until(() => attempts()[2], 'the replay');
    assert.equal(attempts().length, 3);
  } finally {
    await app.stop();
    const queue = new Queue(name, { connection });
    await queue.obliterate({ force: true });
    await queue.close();
  }
});

test('a replay at the moment of an automatic retry runs the job once', async () => {
  for (const wait of [300, 370, 390, 410, 450]) {
    const name = `race-${process.pid}-${wait}`;
    const app = await startApp('worker.ts', {
      env: { QUEUE_NAME: name, RETRY_IN: '400' },
      server: port,
    });
    const attempts = () => server.all('job').filter(({ job }) => job?.queue === name);
    try {
      await until(
        () => [...server.processes.values()].some(({ queues }) => queues.includes(`bull:${name}`)),
        'the worker',
      );
      await fetch(`http://127.0.0.1:${app.port}/`);
      const first = await until(() => attempts()[0], 'the first attempt');
      assert.ok(first.job && first.endedAt);
      await new Promise((resolve) => setTimeout(resolve, (first.endedAt ?? 0) + wait - Date.now()));
      server.send({
        command: { attempt: 1, commandId: name, job: first.job, kind: 'job' },
        type: 'replay',
      });
      const result = await until(
        () => server.results.find(({ commandId }) => commandId === name),
        'the answer',
      );
      await until(() => attempts()[1], 'the second attempt');
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(attempts().length, 2, `${wait} ms: ${JSON.stringify(result)}`);
    } finally {
      await app.stop();
      const queue = new Queue(name, { connection });
      await queue.obliterate({ force: true });
      await queue.close();
    }
  }
});
