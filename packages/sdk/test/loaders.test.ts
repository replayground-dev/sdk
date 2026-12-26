import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { addExternal } from '../dist/loader.js';
import { FakeServer, fixture, home, REGISTER, startApp, until, writeAccessKey } from './helpers.ts';

for (const [title, file, args] of [
  ['CommonJS', 'small.cjs', []],
  ['ES modules', 'small.ts', []],
  ['tsx', 'small.ts', ['--import=tsx']],
  ['tsx with CommonJS', 'small.cjs', ['--import=tsx']],
] as const) {
  test(`captures both Postgres libraries under ${title}`, async () => {
    const server = new FakeServer();
    const app = await startApp(file, { args, server: await server.listen() });
    try {
      await until(() => server.connected, 'the SDK to connect');
      await fetch(`http://127.0.0.1:${app.port}/`);
      await until(() => server.all('query').length === 2, 'two queries');
      assert.deepEqual(
        server.all('query').map(({ sql }) => sql),
        ['select 1 as one', 'select 2 as two'],
      );
    } finally {
      await app.stop();
      server.close();
    }
  });
}

const HOOK = `--import=${pathToFileURL(fixture('hook.mjs')).href}`;
for (const [title, args] of [
  ['before', [HOOK]],
  ['after', [`--import=${REGISTER}`, HOOK]],
] as const)
  test(`works when the import hook of OpenTelemetry loads ${title} it`, async () => {
    const plain = await startApp('hooked.mjs', { args: [HOOK] });
    await plain.stop();
    const server = new FakeServer();
    const app = await startApp('hooked.mjs', { args, server: await server.listen() });
    try {
      await until(() => server.connected, 'the SDK to connect');
      assert.equal(await (await fetch(`http://127.0.0.1:${app.port}/`)).text(), 'ok');
      await until(() => server.all('job').length === 1, 'the job');
      const kinds = server
        .all('request')
        .flatMap(({ contextId }) =>
          [...server.steps.values()]
            .filter((step) => step.contextId === contextId)
            .map(({ kind }) => kind),
        );
      // Each step once: a library that is watched twice would report everything twice.
      assert.deepEqual(kinds.toSorted(), [
        'email',
        'enqueue',
        'query',
        'query',
        'query',
        'request',
      ]);
    } finally {
      await app.stop();
      server.close();
    }
  });

test('sends nothing to another program that uses the same port', async () => {
  let received = '';
  let calls = 0;
  const other = createServer((request, response) => {
    calls += 1;
    request.on('data', (chunk) => (received += chunk));
    request.on('error', () => undefined);
    response.end('<h1>Not Replayground</h1>\n');
  }).listen(0, '127.0.0.1');
  await until(() => other.listening, 'the other program');
  const app = await startApp('small.cjs', { server: (other.address() as AddressInfo).port });
  try {
    await until(() => calls > 1, 'the SDK to try again');
    assert.equal((await fetch(`http://127.0.0.1:${app.port}/`)).status, 200);
    await until(() => calls > 2, 'another try');
    assert.equal(received, '');
    assert.equal(app.child.exitCode, null);
  } finally {
    await app.stop();
    other.closeAllConnections();
    other.close();
  }
});

test('proves who it is, and sends nothing to a server that cannot do the same', async () => {
  const server = new FakeServer();
  server.isHonest = false;
  const app = await startApp('small.cjs', { server: await server.listen() });
  try {
    await until(() => server.asked.length > 1, 'the SDK to try again');
    await fetch(`http://127.0.0.1:${app.port}/`);
    assert.deepEqual([...new Set(server.asked)], ['GET /agent/hello']);
    assert.equal(server.raw, '');
    server.isHonest = true;
    await until(() => server.processes.size, 'the SDK to connect');
    assert.equal(server.refused, 0);
  } finally {
    await app.stop();
    server.close();
  }
});

test('waits quietly for the key of the server', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'replayground-none-'));
  const server = new FakeServer();
  const app = await startApp('small.cjs', {
    env: { REPLAYGROUND_HOME: folder },
    server: await server.listen(),
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual(server.asked, []);
    writeAccessKey(folder);
    await until(() => server.processes.size, 'the SDK to connect');
    assert.doesNotMatch(app.output(), /replayground/iu);
  } finally {
    await app.stop();
    server.close();
    rmSync(folder, { recursive: true });
  }
});

test('turns off when the app makes itself a production one after the preload', async () => {
  const server = new FakeServer();
  const app = await startApp('small.cjs', {
    args: [
      '--import',
      'data:text/javascript,setTimeout(()=>{process.env.NODE_ENV="Production "},1)',
    ],
    server: await server.listen(),
  });
  try {
    assert.equal((await fetch(`http://127.0.0.1:${app.port}/`)).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(server.steps.size, 0);
    assert.equal(server.connected, false);
    assert.equal((await fetch(`http://127.0.0.1:${app.port}/`)).status, 200);
  } finally {
    await app.stop();
    server.close();
  }
});

test('stays off in production, and unless it is asked to start', () => {
  const run = (env: NodeJS.ProcessEnv): readonly [string, string] => {
    const { stderr, stdout } = spawnSync(
      process.execPath,
      [`--import=${REGISTER}`, '-e', "console.log(Symbol.for('replayground') in globalThis)"],
      {
        encoding: 'utf8',
        env: { ...process.env, REPLAYGROUND: '1', REPLAYGROUND_HOME: home, ...env },
      },
    );
    return [stdout.trim(), stderr.trim()];
  };
  assert.deepEqual(run({}), ['true', '']);
  assert.deepEqual(run({ REPLAYGROUND: undefined }), ['false', '']);
  assert.deepEqual(run({ REPLAYGROUND: '0' }), ['false', '']);
  for (const NODE_ENV of ['production', ' Production', 'PRODUCTION\n']) {
    const [attached, warning] = run({ NODE_ENV });
    assert.equal(attached, 'false', NODE_ENV);
    assert.match(warning, /development only/u);
  }
});

test('does not keep a finished script alive or print anything', () => {
  const result = spawnSync(
    process.execPath,
    [`--import=${REGISTER}`, '-e', "require('postgres'); console.log('done')"],
    {
      cwd: fixture('..'),
      encoding: 'utf8',
      env: { ...process.env, REPLAYGROUND: '1', REPLAYGROUND_HOME: home },
      timeout: 5000,
    },
  );
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, 'done\n', '']);
});

test('adds its Next.js setting without losing the existing ones', () => {
  const config = addExternal({
    serverExternalPackages: ['sharp', 'pg'],
    transpilePackages: ['bullmq'],
  });
  assert.deepEqual(config.serverExternalPackages, [
    'sharp',
    'pg',
    '@redis/client',
    'ioredis',
    'mysql2',
    'nodemailer',
    'postgres',
    'redis',
  ]);
  assert.equal(Object.isFrozen(addExternal(Object.freeze({}))), true);
});
