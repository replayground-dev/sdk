import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import pg from 'pg';
import postgres from 'postgres';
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
type Transact = Parameters<typeof canChange>[1];
const withPg =
  (connection: string): Transact =>
  async (mode, work) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error('relation "undo.gone" does not exist');
    }
    const client = new pg.Client({ connectionString: connection });
    await client.connect();
    try {
      await client.query(`begin ${mode}`);
      const answer = await work(async (sql, params) => (await client.query(sql, [...params])).rows);
      await client.query('commit');
      return answer;
    } finally {
      await client.end();
    }
  };
/** This driver gives up on a transaction after its first error, also when that was caught. */
const withPostgres =
  (connection: string): Transact =>
  async (mode, work) => {
    const client = postgres(connection, { max: 1, onnotice: () => undefined });
    try {
      let answer: unknown;
      await client.begin(mode, async (transaction) => {
        answer = await work((sql, params) =>
          transaction.unsafe(sql, params as never[], { prepare: false }),
        );
      });
      return answer as Awaited<ReturnType<typeof work>>;
    } finally {
      await client.end();
    }
  };
const connectWith = (run: Transact): void => canChange('test', run, true);
/** Most apps connect as somebody who may not skip triggers. */
const plainUser = `undo_user_${process.pid}`;
await server.query(`create role ${plainUser} login password 'plain'`);
const plain = new URL(connectionString);
plain.username = plainUser;
plain.password = 'plain';
beforeEach(async () => {
  connectWith(withPg(connectionString));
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
  await server.query(`drop role ${plainUser}`);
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
    create trigger touch before insert or update on undo.teams for each row execute function undo.touch();
  `);
  const second = await replay("update undo.teams set name = 'A' where id = 2");
  assert.ok(second);
  const now = await dump();
  await db.query('alter table undo.teams enable always trigger touch');
  await assert.rejects(undo(second.undo), /such as a trigger/u);
  assert.equal(await dump(), now);
  await db.query('alter table undo.teams enable trigger touch');
  await undo(second.undo);
  assert.equal(await dump(), before, 'a trigger that keeps a date does not stop it');
});

test('puts back unique values that were swapped, and numbers of the database', async () => {
  await db.query(`
    create table undo.cards (id text primary key, place int not null unique,
      seq int generated always as identity, on_top_of text references undo.cards);
    insert into undo.cards (id, place, on_top_of) values ('a', 1, null), ('b', 2, 'a');
  `);
  const read = async (): Promise<unknown> =>
    (await db.query('select * from undo.cards order by id')).rows;
  const before = await read();
  const found = await replay(
    'update undo.cards set place = -place',
    'update undo.cards set place = case id when $$a$$ then 2 else 1 end',
  );
  assert.ok(found);
  await undo(found.undo);
  assert.deepEqual(await read(), before);
});

test('reads tables whose columns have the short names that the queries use', async () => {
  await db.query(`
    create table undo.short (id int primary key, t text, x int, k text, r text);
    create table undo.shorter (g int primary key, t json, y json, x int);
    insert into undo.short values (1, 'a', 1, 'k', 'r');
    insert into undo.shorter values (1, '{"a": 1}', 'null', 1);
  `);
  const read = async (): Promise<unknown> => [
    (await db.query('select * from undo.short')).rows,
    (await db.query('select g, t::text, y::text, x from undo.shorter')).rows,
  ];
  const before = await read();
  const found = await replay(
    "update undo.short set t = 'b', x = 2",
    "update undo.shorter set t = null, y = '2'",
  );
  assert.equal(found?.rows.length, 2);
  await undo(found.undo);
  assert.deepEqual(await read(), before);
});

test('never leaves a row that points at nothing', async () => {
  await db.query(`
    create table undo.codes (id int primary key, code int not null unique);
    create table undo.uses (id int primary key, code int references undo.codes (code));
    insert into undo.codes values (1, 1), (2, 2);
  `);
  const found = await replay('update undo.codes set code = code + 10');
  await db.query('insert into undo.uses values (1, 11)');
  assert.ok(found);
  await assert.rejects(undo(found.undo), /points? at nothing|violates foreign key/u);
  assert.deepEqual((await db.query('select code from undo.codes order by id')).rows, [
    { code: 11 },
    { code: 12 },
  ]);
});

test('puts back rows of tables that inherit from the one that was written', async () => {
  await db.query(`
    create table undo.places (id int primary key, name text);
    create table undo.cities (people int, primary key (id)) inherits (undo.places);
    create table undo.capitals (country text, primary key (id)) inherits (undo.cities);
    create table undo.ruins () inherits (undo.places);
    create table undo.visits (id int primary key, place int references undo.places (id));
    insert into undo.places values (1, 'Hill');
    insert into undo.cities values (2, 'Haifa', 280000);
    insert into undo.capitals values (3, 'Oslo', 700000, 'Norway');
    insert into undo.visits values (1, 1);
  `);
  const read = async (): Promise<unknown> => [
    (await db.query('select tableoid::regclass::text as t, * from undo.places order by id')).rows,
    (await db.query('select * from undo.cities order by id')).rows,
    (await db.query('select * from undo.capitals order by id')).rows,
  ];
  const before = await read();
  const found = await replay(
    "update undo.places set name = name || '!'",
    'delete from undo.cities where id = 3',
  );
  assert.deepEqual(found?.rows.map(({ change, table }) => `${change} ${table}`).toSorted(), [
    'removed undo.capitals',
    'updated undo.cities',
    'updated undo.places',
  ]);
  assert.deepEqual(found.missed, ['undo.ruins'], 'it has no key, so nobody can tell');
  await undo(found.undo);
  assert.deepEqual(await read(), before);

  for (const text of [
    "insert into undo.places values (4, 'New')",
    "update only undo.places set name = 'B' where id = 1",
  ])
    assert.deepEqual((await replay(text))?.missed, [], text);
});

test('puts back lists, records and types of extensions as they were', async () => {
  await db.query(`
    create extension if not exists hstore schema undo;
    create type undo.size as (w int, about jsonb);
    create domain undo.notes as jsonb;
    create domain undo.short_notes as undo.notes;
    create table undo.odd (id int primary key, list jsonb[], counts int[], grid text[][],
      size undo.size, sizes undo.size[], pairs undo.hstore, note undo.short_notes, span int4range);
    insert into undo.odd values (1, array['null'::jsonb, null, '{"a": [null]}', '"null"'], '[0:1]={1,2}',
      '{{"a,\\"b",null},{"NULL",""}}', row(1, 'null'), array[row(2, 'null')::undo.size, null],
      'a=>1, b=>NULL', 'null', '[1,5)');
  `);
  const read = async (): Promise<unknown> => [
    (await db.query('select o::text as o from undo.odd o')).rows,
    (
      await db.query(
        'select list[1] is null as a, list[2] is null as b, note is null as c from undo.odd',
      )
    ).rows,
  ];
  const before = await read();
  for (const text of [
    'update undo.odd set list = null, counts = null, grid = null, size = null, sizes = null, pairs = null, note = null, span = null',
    'update undo.odd set list[1] = null',
    'delete from undo.odd',
  ]) {
    const found = await replay(text);
    assert.equal(found?.rows.length, 1, text);
    await undo(JSON.parse(JSON.stringify(found.undo)));
    assert.deepEqual(await read(), before, text);
  }
});

test('names tables that cannot be put back, and stays quiet about reads', async () => {
  const found = await replay('insert into undo.loose values (1)');
  assert.deepEqual([found?.missed, found?.rows], [['undo.loose'], []]);
  assert.equal(await replay('select * from undo.teams'), undefined);
});

const grant = (): Promise<unknown> =>
  db.query(`grant usage on schema undo to ${plainUser};
    grant all on all tables in schema undo to ${plainUser}`);

test('tries every way with every driver, also as a user who may not skip triggers', async () => {
  await db.query(`
    create table undo.places (id int primary key, place int not null unique);
    create table undo.stamped (id int primary key, n int, at timestamptz);
    create function undo.stamp() returns trigger language plpgsql as
      $$ begin new.at = old.at; return new; end $$;
    create trigger stamp before update on undo.stamped for each row execute function undo.stamp();
    insert into undo.places values (1, 1), (2, 2);
    insert into undo.stamped values (1, 1, '2020-01-01');
  `);
  await grant();
  const read = async (): Promise<unknown> => [
    (await db.query('select * from undo.places order by id')).rows,
    (await db.query('select * from undo.stamped')).rows,
  ];
  const before = await read();
  for (const use of [withPg, withPostgres]) {
    connectWith(use(connectionString));
    const swapped = await replay(
      'update undo.places set place = -place',
      'update undo.places set place = 3 + place where id = 1',
      'update undo.places set place = 1 where id = 2',
    );
    assert.ok(swapped);
    await undo(swapped.undo);
    assert.deepEqual(await read(), before, use.name);

    connectWith(use(plain.href));
    const stamped = await replay('update undo.stamped set n = 2');
    assert.ok(stamped);
    await undo(stamped.undo);
    assert.deepEqual(await read(), before, use.name);
  }
});

test('undoes nothing when a trigger would write more, or when it may not', async () => {
  await db.query(`
    create function undo.audit() returns trigger language plpgsql as
      $$ begin insert into undo.logs (text) values (tg_op); return null; end $$;
    create trigger audit after insert or update or delete on undo.quiet
      for each row execute function undo.audit();
  `);
  await grant();
  connectWith(withPg(plain.href));
  const audited = await replay('update undo.quiet set n = 2');
  assert.ok(audited);
  const now = await dump();
  await assert.rejects(undo(audited.undo), /A trigger in the database writes to undo\.logs/u);
  assert.equal(await dump(), now);

  await db.query(`revoke delete on undo.teams from ${plainUser}`);
  const added = await replay("insert into undo.teams values (5, 'E')");
  assert.ok(added);
  await assert.rejects(undo(added.undo), /permission denied/u);
});

test('leaves newer rows alone that follow a changed value', async () => {
  for (const action of ['set null', 'cascade']) {
    await db.query(`
      drop table if exists undo.uses, undo.codes;
      create table undo.codes (id int primary key, code int unique, note text);
      create table undo.uses (id int primary key,
        code int references undo.codes (code) on update ${action});
      insert into undo.codes values (1, 1);
    `);
    const found = await replay('update undo.codes set code = 11');
    await db.query('insert into undo.uses values (1, 11)');
    assert.ok(found);
    await assert.rejects(undo(found.undo), /points at a row that the replay changed/u, action);
    assert.deepEqual((await db.query('select code from undo.uses')).rows, [{ code: 11 }]);
    // A link to a value that stays the same is no reason to stop.
    const other = await replay("update undo.codes set note = 'x'");
    assert.ok(other);
    await undo(other.undo);
    assert.deepEqual((await db.query('select note from undo.codes')).rows, [{ note: null }]);
  }
});

test('knows that rows may point at another part of a table', async () => {
  await db.query(`
    create table undo.events (id int primary key, n int) partition by range (id);
    create table undo.events_1 partition of undo.events for values from (0) to (10);
    create table undo.events_2 partition of undo.events for values from (10) to (20);
    create table undo.seats (id int primary key, event int references undo.events);
    create function undo.raise() returns trigger language plpgsql as
      $$ begin new.n = new.n + 100; return new; end $$;
    create trigger raise before update on undo.events for each row execute function undo.raise();
    insert into undo.events values (1, 1), (11, 1);
    insert into undo.seats values (1, 1), (2, 11);
  `);
  const found = await replay('update undo.events_1 set n = 5 where id = 1');
  assert.ok(found);
  await undo(found.undo);
  assert.deepEqual((await db.query('select n from undo.events order by id')).rows, [
    { n: 1 },
    { n: 1 },
  ]);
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
  for (const [text, tables, mayDoMore] of cases) {
    const { deep: _, ...found } = targetsOf(text);
    assert.deepEqual(found, { mayDoMore, tables }, text);
  }
  assert.deepEqual(targetsOf('truncate a, only b').deep, ['a']);
  assert.deepEqual(targetsOf('insert into a select 1').deep, []);
  assert.deepEqual(targetsOf('merge into a using b on true').deep, ['a']);
});
