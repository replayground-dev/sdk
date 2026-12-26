import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Queue } from 'bullmq';
import postgres from 'postgres';

const url = process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test';
const redis = process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:56380';
const sql = postgres(url, { max: 1, onnotice: () => undefined });
const modules = fileURLToPath(new URL('../../../node_modules', import.meta.url));
const fixture = (name: string): string =>
  fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
before(() =>
  sql`drop schema if exists apps cascade`.then(() =>
    sql.unsafe(`create schema apps;
      create table apps.teams (id serial primary key, name text not null);
      create table apps.invites (id int primary key generated always as identity, team_id int not null references apps.teams, email text);
      create table apps.sent (id serial primary key, invite_id int not null references apps.invites)`),
  ),
);
after(() => sql.end());

function run(args: readonly string[], env: NodeJS.ProcessEnv = {}, cwd = process.cwd()) {
  const start = Date.now();
  const { stdout, stderr, status } = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, NO_COLOR: '1', ...env },
    timeout: 40_000,
  });
  return { ms: Date.now() - start, output: stdout + stderr, status };
}
const TAP = ['--test', '--test-reporter=tap'];

test('counts the writes of an app that uses the same driver as the saved rows', () => {
  const { output, status } = run([...TAP, fixture('same-driver.test.ts')]);
  assert.equal(status, 0, output);
});

for (const [how, args] of [
  ['node --test', TAP],
  ['plain node', ['--test-reporter=tap']],
] as const)
  test(`ends by itself with ${how} when the app closes nothing`, () => {
    const good = run([...args, fixture('open.test.ts')]);
    assert.equal(good.status, 0, good.output);
    assert.match(good.output, /# pass 3\n# fail 0/u);
    assert.match(good.output, /cleaned up/u);
    const thrown = run([...args, fixture('open.test.ts')], { BROKEN: '1' });
    assert.equal(thrown.status, 1, thrown.output);
    assert.match(thrown.output, /No template named invite/u);
    assert.match(thrown.output, /# pass 1\n# fail 2/u);
    const different = run([...args, fixture('open.test.ts')], { BROKEN: '2' });
    assert.equal(different.status, 1, different.output);
    assert.match(different.output, /Added to other, 1 row/u);
    assert.match(different.output, /# pass 1\n# fail 2/u);
  });

test('ends when something was open before the first replay, and keeps the failure', () => {
  for (const args of [TAP, ['--test-reporter=tap']]) {
    const good = run([...args, fixture('early.test.ts')]);
    assert.equal(good.status, 0, good.output);
    const broken = run([...args, fixture('early.test.ts')], { BROKEN: '1' });
    assert.equal(broken.status, 1, broken.output);
    assert.match(broken.output, /No template named invite/u);
  }
});

for (const pool of ['forks', 'threads'])
  test(`ends by itself with Vitest in the ${pool} pool when the app closes nothing`, () => {
    const args = [
      join(modules, 'vitest/vitest.mjs'),
      'run',
      `--pool=${pool}`,
      '--root',
      fixture('vitest-open'),
    ];
    const good = run(args);
    assert.equal(good.status, 0, good.output);
    assert.match(good.output, /Tests\s+2 passed/u);
    assert.doesNotMatch(good.output, /hanging|timed? ?out|did not exit/iu);
    const different = run(args, { BROKEN: '2' });
    assert.equal(different.status, 1, different.output);
    assert.match(different.output, /Added to other, 1 row/u);
  });

test('runs a processor of NestJS, without the work of its startup or its queue', async () => {
  const prefix = `nest-${process.pid}`;
  const queue = new Queue('email', { connection: { url: redis }, prefix });
  try {
    // A real job that waits. A test must never take it.
    await queue.add('real', { inviteId: 7 });
    const { output, status } = run([...TAP, fixture('nest.test.ts')], { QUEUE_PREFIX: prefix });
    assert.equal(status, 0, output);
    assert.match(output, /# pass 2/u);
    assert.equal(await queue.getWaitingCount(), 1);
  } finally {
    await queue.obliterate({ force: true });
    await queue.close();
  }
});

/** Only one folder of the monorepo has the driver, and the test starts from its root. */
for (const place of ['tests', 'config', 'apps/worker'])
  test(`finds the driver of a monorepo in ${place}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'replayground-monorepo-'));
    const link = (from: string, to: string): void => {
      mkdirSync(dirname(join(root, to)), { recursive: true });
      symlinkSync(from, join(root, to));
    };
    const write = (file: string, text: string): void => {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    };
    try {
      for (const folder of ['tests', 'config'])
        for (const name of ['sdk', 'test'])
          link(
            join(modules, '@replayground', name),
            `${folder}/node_modules/@replayground/${name}`,
          );
      link(join(modules, 'pg'), `${place}/node_modules/pg`);
      write('package.json', '{"type":"module"}');
      write('apps/worker/package.json', '{"type":"module"}');
      write('apps/worker/src/job.js', 'export const run = async () => undefined;');
      write(
        'config/replayground.config.js',
        `import { defineConfig } from '@replayground/sdk';
         export default defineConfig({
           handlers: { email: async (job) => (await import('../apps/worker/src/job.js')).run(job) },
           test: { database: ${JSON.stringify(url)} },
         });`,
      );
      write(
        'tests/saved.test.js',
        `import { test } from 'node:test';
         import { replay } from '@replayground/test';
         import config from '../config/replayground.config.js';
         test('saved', () => replay(config, {
           expect: { writes: [] }, job: { data: {}, name: 'x' }, queue: 'email',
           rows: { 'apps.teams': [{ id: 3, name: 'Acme' }] },
         }));`,
      );
      const { output, status } = run([...TAP, 'tests/saved.test.js'], {}, root);
      assert.equal(status, 0, output);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
