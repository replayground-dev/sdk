import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import pg from 'pg';
import type { Note } from '../dist/notes.js';
import { canChange, finishTracking, takeTracker, targetsOf, track, undo } from '../dist/undo.js';

const shared = process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test';
// A trigger makes undo compare every table, and other test files write to the shared database.
const name = `undo_${process.pid}`;
const server = new pg.Client({ connectionString: shared });
await server.connect();
await server.query(`create database ${name}`);
const own = new URL(shared);
own.pathname = name;
const connectionString = own.href;
const db = new pg.Client({ connectionString });
await db.connect();
let failures = 0;
canChange(
  'test',
  async (mode, work) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error('relation "undo.gone" does not exist');
    }
    const client = new pg.Client({ connectionString });
    await client.connect();
    try {
      await client.query(`begin ${mode}`);
      const answer = await work(async (sql, params) => (await client.query(sql, [...params])).rows);
      await client.query('commit');
      return answer;
    } finally {
      await client.end();
    }
  },
  true,
);
beforeEach(async () => {
  await db.query(`
    drop schema if exists undo cascade; create schema undo;
    create table undo.teams (id bigint primary key, name text, "createdAt" timestamptz default now());
    create table undo.members (
      team_id bigint references undo.teams on delete cascade, email text, seat int,
      about json, tags text[], photo bytea, price numeric(20, 6),
      label text generated always as (upper(email)) stored,
      primary key (team_id, email), unique (team_id, seat)
    );
    create table undo.logs (id int generated always as identity primary key, text text);
    create table undo.quiet (id int primary key, n int);
    create table undo.loose (n int);
    insert into undo.teams values (9007199254740993, 'Acme'), (2, 'Other');
    insert into undo.members values
      (9007199254740993, 'noa@acme.test', 1, '{"b": 1,  "a": 9007199254740993}', '{x,"y z"}', '\\x00ff', 12.345678),
      (2, 'omer@acme.test', 1, null, null, null, null);
    insert into undo.logs (text) values ('one'), ('two');
    insert into undo.quiet values (1, 1);
  `);
});
after(async () => {
  await db.end();
  await server.query(`drop database ${name}`);
  await server.end();
});

const dump = async (): Promise<string> => {
  const parts = await Promise.all(
    ['teams', 'members', 'logs', 'quiet'].map(async (name) =>
      (await db.query(`select t::text as t from undo.${name} t order by t::text`)).rows.map(
        ({ t }: { readonly t: string }) => t,
      ),
    ),
  );
  return JSON.stringify(parts, null, 1);
};
/** Runs statements the way a replayed job would. */
async function replay(...statements: readonly string[]): ReturnType<typeof finishTracking> {
  await track('job');
  const tracker = takeTracker('job');
  assert.ok(tracker);
  for (const text of statements) {
    tracker.notes.push({ pack: () => [text], result: 1, source: 0 } as unknown as Note);
    await db.query(text);
  }
  return finishTracking(tracker);
}

test('puts back added, updated and removed rows of every type', async () => {
  const before = await dump();
  const found = await replay(
    "insert into undo.teams values (3, 'New')",
    "insert into undo.members (team_id, email, seat) values (3, 'dana@acme.test', 1)",
    'update undo.members set about = \'{"c": 2}\', tags = null, photo = null, price = 1 where seat = 1 and team_id <> 3',
    'delete from undo.logs where id = 1',
  );
  assert.ok(found);
  assert.deepEqual(found.rows.map(({ change, table }) => `${change} ${table}`).toSorted(), [
    'added undo.members',
    'added undo.teams',
    'removed undo.logs',
    'updated undo.members',
    'updated undo.members',
  ]);
  assert.notEqual(await dump(), before);
  await undo(JSON.parse(JSON.stringify(found.undo)));
  assert.equal(await dump(), before);
});

test('puts back what the database removed by itself', async () => {
  const before = await dump();
  const found = await replay('delete from undo.teams where id = 9007199254740993');
  assert.equal(found?.rows.length, 2);
  await undo(found.undo);
  assert.equal(await dump(), before);
});

test('puts back a row whose unique value a new row took', async () => {
  const before = await dump();
  const found = await replay(
    'delete from undo.members where team_id = 2',
    "insert into undo.members (team_id, email, seat) values (2, 'new@acme.test', 1)",
  );
  assert.ok(found);
  await undo(found.undo);
  assert.equal(await dump(), before);
});

test('reads the tables again when one was dropped in the middle', async () => {
  const before = await dump();
  failures = 2;
  const found = await replay('delete from undo.logs');
  assert.equal(failures, 0);
  assert.ok(found);
  await undo(found.undo);
  assert.equal(await dump(), before);
});

test('undoes nothing when a row changed since', async () => {
  const found = await replay("update undo.teams set name = 'A'", 'delete from undo.logs');
  assert.ok(found);
  await db.query("update undo.teams set name = 'B' where id = 2");
  const now = await dump();
  await assert.rejects(undo(found.undo), /undo\.teams has changed since the replay/u);
  assert.equal(await dump(), now);
});

test('undoes nothing when a newer row points at an added one', async () => {
  const found = await replay("insert into undo.teams values (3, 'New')");
  assert.ok(found);
  await db.query("insert into undo.members (team_id, email) values (3, 'late@acme.test')");
  const now = await dump();
  await assert.rejects(undo(found.undo), /undo\.members points at a row/u);
  assert.equal(await dump(), now);
});

test('keeps the null of JSON apart from the null of the database', async () => {
  await db.query("update undo.members set about = 'null' where team_id = 2");
  const before = await dump();
  const nulls = async (): Promise<unknown> =>
    (await db.query('select about is null as n from undo.members order by team_id')).rows;
  const expected = await nulls();
  const found = await replay(
    'update undo.members set seat = 9 where team_id = 2',
    'delete from undo.members where team_id = 9007199254740993',
  );
  assert.ok(found);
  await undo(found.undo);
  assert.equal(await dump(), before);
  assert.deepEqual(await nulls(), expected);
});

test('says that it cannot put back what was written through a view', async () => {
  await db.query('create view undo.names as select id, name from undo.teams');
  const found = await replay("update undo.names set name = 'A' where id = 2");
  assert.deepEqual([found?.missed, found?.rows], [['undo.names'], []]);
});

test('names a table that lost rows it cannot bring back', async () => {
  await db.query(`
    create table undo.visits (team_id bigint references undo.teams on delete cascade);
    insert into undo.visits values (2)`);
  assert.deepEqual((await replay('delete from undo.teams where id = 2'))?.missed, ['undo.visits']);
  assert.deepEqual((await replay("insert into undo.teams values (4, 'D')"))?.missed, []);
});

test('undoes nothing twice', async () => {
  const found = await replay("insert into undo.teams values (3, 'New')");
  assert.ok(found);
  await undo(found.undo);
  await assert.rejects(undo(found.undo), /has changed since/u);
});

test('leaves tables alone that the replay did not write', async () => {
  await track('job');
  const tracker = takeTracker('job');
  assert.ok(tracker);
  tracker.notes.push({
    pack: () => ["update undo.teams set name = 'A'"],
  } as unknown as Note);
  await db.query("update undo.teams set name = 'A'");
  // Someone else, at the same moment.
  await db.query('update undo.quiet set n = 2');
  const found = await finishTracking(tracker);
  assert.deepEqual([...new Set(found?.rows.map(({ table }) => table))], ['undo.teams']);
});

test('finds what a trigger wrote, and says when one gets in the way', async () => {
  await db.query(`
    create function undo.note() returns trigger language plpgsql as
      $$ begin insert into undo.logs (text) values ('changed'); return new; end $$;
    create trigger note after insert on undo.quiet for each row execute function undo.note();
  `);
  const before = await dump();
  const found = await replay('insert into undo.quiet values (2, 2)');
  assert.equal(found?.rows.length, 2);
  await undo(found.undo);
  assert.equal(await dump(), before);

  await db.query(`
    create function undo.touch() returns trigger language plpgsql as
      $$ begin new."createdAt" = clock_timestamp(); return new; end $$;
    create trigger touch before update on undo.teams for each row execute function undo.touch();
  `);
  const second = await replay("update undo.teams set name = 'A' where id = 2");
  assert.ok(second);
  const now = await dump();
  await assert.rejects(undo(second.undo), /such as a trigger/u);
  assert.equal(await dump(), now);
});

test('names tables that cannot be put back, and stays quiet about reads', async () => {
  const found = await replay('insert into undo.loose values (1)');
  assert.deepEqual([found?.missed, found?.rows], [['undo.loose'], []]);
  assert.equal(await replay('select * from undo.teams'), undefined);
});

test('finds the target of a statement', () => {
  const cases: readonly (readonly [string, readonly string[], boolean])[] = [
    ['insert into "invites" ("id") values (default) returning "id"', ['invites'], false],
    ['insert into a.b (x) values ($1) on conflict (x) do update set x = 1', ['a.b'], false],
    ['update only teams set name = lower($1) where id = $2', ['teams'], false],
    ['with x as (delete from a returning *) insert into b select * from x', ['a', 'b'], false],
    ['select id from jobs for update skip locked', [], false],
    ['select id from jobs for no key update', [], false],
    ['truncate table a', ['a'], false],
    ['truncate a, only c.b', ['a', 'c.b'], false],
    ['truncate a cascade', ['a'], true],
    ['select a.close_month($1)', [], true],
    ['select a.lower($1)', [], true],
    ['select close_month($1)', [], true],
    ['call close_month()', [], true],
    ["select 'insert into a'", [], false],
  ];
  for (const [text, tables, mayDoMore] of cases)
    assert.deepEqual(targetsOf(text), { mayDoMore, tables }, text);
});
