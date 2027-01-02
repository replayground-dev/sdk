import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import type { StepEvent } from '@replayground/protocol';
import { FakeServer, startApp, until } from './helpers.ts';

/** Opens one page of an app that may end because of it. */
async function visit(
  url: string,
  env: NodeJS.ProcessEnv = {},
): Promise<{ readonly steps: readonly StepEvent[]; readonly code: number | null }> {
  const server = new FakeServer();
  const app = await startApp('crash.ts', { env, server: await server.listen() });
  try {
    const ended = once(app.child, 'exit');
    await fetch(`http://127.0.0.1:${app.port}${url}`, { signal: AbortSignal.timeout(400) }).catch(
      () => undefined,
    );
    if (env['SURVIVES'] === undefined) await ended;
    await until(() => server.steps.size > 0, 'a step');
    await new Promise((resolve) => setTimeout(resolve, 200));
    return { code: app.child.exitCode, steps: [...server.steps.values()] };
  } finally {
    await app.stop();
    server.close();
  }
}
const named = (steps: readonly StepEvent[]) => ({
  crash: steps.find(({ uncaught }) => uncaught === true),
  request: steps.find(({ kind }) => kind === 'request'),
});

test('sends the request that stopped the app, ready to be replayed', async () => {
  const { code, steps } = await visit('/timer');
  const { crash, request } = named(steps);
  assert.equal(code, 1);
  assert.equal(crash?.error?.message, 'Thrown in a timer');
  assert.match(crash.error.stack, /crash\.ts/u);
  assert.equal(crash.contextId, request?.contextId);
  assert.equal(request?.status, 'failed');
  assert.equal(request.statusCode, undefined);
  assert.notEqual(request.sealed, undefined);
});

test('ties an error to a request that had already answered', async () => {
  const { crash, request } = named((await visit('/late')).steps);
  assert.equal(crash?.error?.message, 'Nobody waited');
  assert.equal(crash.contextId, request?.contextId);
  assert.equal(request?.status, 'ok');
  assert.equal(request.statusCode, 200);
});

test('shows an error once that the app throws again', async () => {
  const { code, steps } = await visit('/late', { RETHROWS: '1' });
  assert.equal(code, 1);
  assert.equal(steps.filter(({ uncaught }) => uncaught === true).length, 1);
});

test('sends what it has when the app ends itself, with the same exit code', async () => {
  const { code, steps } = await visit('/exit');
  assert.equal(code, 3);
  assert.equal(named(steps).request?.status, 'running');
});

test('lets an app go on that handles such errors, and does not invent a status', async () => {
  const { code, steps } = await visit('/timer', { SURVIVES: '1' });
  const { crash, request } = named(steps);
  assert.equal(code, null);
  assert.equal(crash?.error?.message, 'Thrown in a timer');
  // The visitor gave up before there was an answer.
  assert.equal(request?.status, 'ok');
  assert.equal(request.statusCode, undefined);
});

/** Opens a page of an app that gets no chance to say goodbye, and returns what it had told by then. */
async function lost(url: string): Promise<StepEvent> {
  const server = new FakeServer();
  const app = await startApp('crash.ts', { server: await server.listen() });
  try {
    await until(() => server.processes.size > 0, 'the app to connect');
    void fetch(`http://127.0.0.1:${app.port}${url}`, { body: '{"a":1}', method: 'POST' }).catch(
      () => undefined,
    );
    return await until(
      () => [...server.steps.values()].find(({ payload }) => payload !== undefined),
      'the request with its body',
      8000,
    );
  } finally {
    app.child.kill('SIGKILL');
    server.close();
  }
}
test('has told of a request that hangs the whole app, or whose app the system kills', async () => {
  for (const url of ['/hang', '/killed']) {
    const request = await lost(url);
    assert.equal(request.status, 'running', url);
    assert.match(request.payload ?? '', /"a": ?1/u, url);
    assert.notEqual(request.sealed, undefined, url);
  }
});

test('sends an error that stops the app before anything else happened', async () => {
  const server = new FakeServer();
  const port = await server.listen();
  await assert.rejects(
    startApp('crash.ts', { env: { CRASH: '1' }, server: port }),
    /at the start/u,
  );
  const crash = await until(() => server.all('custom')[0], 'the error');
  assert.equal(crash.error?.message, 'Stopped at the start');
  server.close();
});
