import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { openDatabase } from '../dist/database.js';

const url = process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test';
const sql = postgres(url, { max: 1, onnotice: () => undefined });
before(() =>
  sql`drop schema if exists kept cascade`.then(() =>
    sql.unsafe(`create schema kept;
        create table kept.teams (id serial primary key, name text not null, secret_a text unique, added_later int default 5, loud text generated always as (upper(name)) stored);
        create table kept.invites (id int primary key generated always as identity, team_id int not null references kept.teams, email text);
        create table kept.sent (id serial primary key, invite_id int not null references kept.invites)`),
  ),
);
after(() => sql.end());

const run = (env: NodeJS.ProcessEnv = {}) => {
  const { stdout, stderr, status } = spawnSync(
    process.execPath,
    [
      '--test',
      '--test-reporter=tap',
      fileURLToPath(new URL('./fixtures/saved.test.ts', import.meta.url)),
    ],
    // Inside another test run, Node would report to the parent instead.
    {
      encoding: 'utf8',
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, ...env },
      timeout: 40_000,
    },
  );
  return { output: stdout + stderr, status };
};

test('passes on working code, every time, and reaches nothing real', () => {
  const { output, status } = run();
  assert.equal(status, 0, output);
  assert.match(output, /# pass 4/u);
});
test('puts whole rows back and leaves defaults to newer columns', async () => {
  const [team] = await sql`select * from kept.teams`;
  assert.deepEqual(
    { ...team },
    { added_later: 5, id: 1, loud: 'ACME', name: 'Acme', secret_a: '[masked] 1' },
  );
  assert.deepEqual(
    (await sql`select id from kept.sent order by id`).map(({ id }) => id),
    [1, 2],
  );
});
test('fails with the error of the job when the bug is back', () => {
  const { output, status } = run({ BROKEN: '1' });
  assert.equal(status, 1);
  assert.match(output, /No template named invite/u);
});
test('fails when the job finishes without doing its work', () => {
  const { output, status } = run({ BROKEN: '2' });
  assert.equal(status, 1);
  assert.match(output, /Join Acme/u);
});
for (const pool of ['forks', 'threads']) {
  const vitest = (env: NodeJS.ProcessEnv = {}) => {
    const { stdout, stderr, status } = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('../../../node_modules/vitest/vitest.mjs', import.meta.url)),
        'run',
        `--pool=${pool}`,
        '--root',
        fileURLToPath(new URL('./fixtures/vitest', import.meta.url)),
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          EXPECT_THREADS: pool === 'threads' ? '1' : '0',
          NODE_TEST_CONTEXT: undefined,
          NO_COLOR: '1',
          ...env,
        },
        timeout: 60_000,
      },
    );
    return { output: stdout + stderr, status };
  };
  test(`works with Vitest in the ${pool} pool`, () => {
    const good = vitest();
    assert.equal(good.status, 0, good.output);
    assert.match(good.output, /Tests\s+3 passed/u);
    const broken = vitest({ BROKEN: '1' });
    assert.equal(broken.status, 1, broken.output);
    assert.match(broken.output, /No template named invite/u);
    const silent = vitest({ BROKEN: '2' });
    assert.equal(silent.status, 1, silent.output);
    assert.match(silent.output, /Join Acme/u);
  });
}
test('refuses a database that is not for tests', async () => {
  for (const name of ['shop', 'latest_prod', 'contest', 'attestations'])
    await assert.rejects(
      openDatabase(`postgres://a:b@127.0.0.1:1/${name}`),
      /only run on a database with the word "test"/u,
      name,
    );
  // These pass the check, and then fail because nothing answers.
  for (const name of ['test', 'shop_test', 'test-shop'])
    await assert.rejects(
      openDatabase(`postgres://a:b@127.0.0.1:1/${name}`).then(({ fill }) => fill({ a: [] })),
      (error) => !String(error).includes('the word "test"'),
      name,
    );
});
