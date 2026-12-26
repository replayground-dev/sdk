import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FakeServer, startApp, until, type App } from '../../sdk/test/helpers.ts';

const server = new FakeServer();
const folder = fileURLToPath(new URL('.', import.meta.url));
const file = new URL('./fixtures/app/app.ts', import.meta.url).href;
const env = { REPLAYGROUND_ROOT: `${folder}fixtures/app` };
let app: App;
let plain: App;
async function read(path: string, from: App = app): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${from.port}${path}`);
  const body = await response.text();
  assert.equal(response.status, 200, body);
  return JSON.parse(body);
}

before(async () => {
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url)),
      'generate',
      '--schema',
      `${folder}fixtures/schema.prisma`,
    ],
    { cwd: folder, env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: '1' }, stdio: 'pipe' },
  );
  plain = await startApp(file, { env });
  app = await startApp(file, { env, server: await server.listen() });
  await until(() => server.connected, 'the SDK to connect');
});
after(async () => {
  await Promise.all([app?.stop(), plain?.stop()]);
  server.close();
});

for (const path of ['/members', '/order', '/unhandled'])
  test(`${path} gives the app the same result with and without the SDK`, async () => {
    const expected = await read(path, plain);
    assert.notEqual(expected, null);
    assert.deepEqual(await read(path), expected);
  });

test('gives back the same client when Replayground is not attached', async () => {
  assert.equal(await read('/same', plain), true);
  assert.equal(await read('/same'), false);
});

test('shows Prisma calls with the SQL they ran inside them', async () => {
  await read('/members');
  const request = await until(
    () => server.all('request').findLast(({ url }) => url === '/members'),
    'the request',
  );
  const steps = [...server.steps.values()].filter(
    ({ contextId, kind }) => contextId === request.contextId && kind === 'custom',
  );
  assert.deepEqual(
    steps.map(({ status, title }) => `${status} ${title}`),
    [
      'ok Deleted from Note',
      'ok Deleted from Member',
      'ok Added to Member',
      'ok Counted Member',
      'ok Read Member',
      'ok Read Member',
      'failed Added to Member',
      'ok Updated Member',
      'ok Read Note',
      'ok Added to Member',
      'ok Counted Member',
      'ok Ran SQL with Prisma',
    ],
  );
  const [, , added] = steps;
  assert.equal(added?.layer, 'database');
  assert.equal(added?.addon, 'Prisma');
  assert.match(added?.payload ?? '', /"visits": "12"/u);
  assert.deepEqual(added?.details?.at(-1), { label: 'Rows', type: 'field', value: '1' });
  assert.match(steps[6]?.error?.name ?? '', /Prisma/u);
  const sql = server.all('query').filter(({ parentId }) => parentId === added?.id);
  assert.ok(sql.some((step) => step.sql?.includes('INSERT INTO') === true));
  assert.doesNotMatch(server.raw, /plain-secret/u);
});
