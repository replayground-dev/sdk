import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import postgres from 'postgres';
import { canAsk, readRows, wholeRows } from '../dist/rows.js';

const sql = postgres(
  process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test',
  { max: 1, onnotice: () => undefined },
);
before(async () => {
  await sql.unsafe(`
    drop schema if exists saved cascade; create schema saved; set search_path to saved, public;
    create table saved.owners (id bigint primary key, name text not null);
    create table saved.teams (id int primary key, owner_id bigint not null references saved.owners, "displayName" text);
    create table saved.invites (id uuid primary key, team_id int not null references saved.teams, email text, state text);
    insert into saved.owners values (9007199254740993, 'Noa');
    insert into saved.teams values (1, 9007199254740993, 'Acme'), (2, 9007199254740993, 'Other');
    insert into saved.invites values ('00000000-0000-4000-8000-000000000001', 1, 'omer@acme.test', 'open');
  `);
  canAsk((text, params) => sql.unsafe(text, params as string[]), true);
});
after(() => sql.end());

test('asks for whole rows and keeps the conditions', () => {
  const cases: readonly (readonly [string, readonly string[] | undefined])[] = [
    ['select "id", "email" from "invites" where "invites"."id" = $1 limit $2', ['invites']],
    [
      'select i.id, (select count(*) from teams) from invites as i left join "saved"."teams" t on t.id = i.team_id where i.id = $1',
      ['invites', 'saved.teams'],
    ],
    [
      "select 'from users' as x, extract(year from now()) from teams, owners o",
      ['teams', 'owners'],
    ],
    ['select team_id, count(*) from invites group by team_id', ['invites']],
    ['select id from invites where id = $1 for update skip locked', ['invites']],
    ['select 1', undefined],
    ['select * from (select 1) x', undefined],
    ['select id from a union select id from b', undefined],
    ['with x as (select 1) select * from x', undefined],
    ['update invites set state = $1', undefined],
    ['select * from generate_series(1, 3)', undefined],
  ];
  for (const [text, tables] of cases) assert.deepEqual(wholeRows(text)?.tables, tables, text);
  assert.doesNotMatch(wholeRows(cases[4]?.[0] ?? '')?.sql ?? '', /for update/u);
  assert.doesNotMatch(wholeRows(cases[3]?.[0] ?? '')?.sql ?? '', /group by/u);
});

test('returns the rows a query read, with the rows they point at first', async () => {
  const { rows } = await readRows([
    {
      params: ['00000000-0000-4000-8000-000000000001'],
      sql: 'select i.email from saved.invites i where i.id = $1',
    },
    { params: [], sql: 'select broken from nowhere' },
  ]);
  assert.deepEqual(
    rows.map(([table, found]) => [table, found.length]),
    [
      ['saved.owners', 1],
      ['saved.teams', 1],
      ['saved.invites', 1],
    ],
  );
  assert.equal(rows[0]?.[1][0]?.['id'], '9007199254740993', 'large ids keep every digit');
  assert.equal(rows[1]?.[1][0]?.['displayName'], 'Acme');
});

test('asks nothing that could change something, or that it does not understand', () => {
  const plain = [
    "select lower(email) from invites where created_at > now() - interval '1 day' and state in ('a', 'b')",
    'select id from invites where email = $1 and exists (select 1 from teams) -- by hand',
    "select data->>'a', id::numeric(10,2) from invites /* route */ where note = 'it''s; fine'",
  ];
  for (const text of plain) assert.deepEqual(wholeRows(text)?.tables, ['invites'], text);
  for (const text of [
    'select id from invites; drop table invites',
    'select id from invites where id = 1); drop table invites; --',
    'select id from invites where pg_terminate_backend(1)',
    "select id from invites where lo_import('/etc/passwd') > 0",
    "select id from invites where nextval('ids') > 0",
    'select id from invites where saved.lower(email) = $1',
    'select id from invites where "evil"(email) = $1',
    'select id from invites where evil /* x */ (email) = $1',
    'select id into copy from invites',
    'select rolpassword from pg_authid',
    'select rolpassword from pg_catalog."pg_authid"',
    "select id from invites where note = E'\\'' or evil() --'",
    'select id from invites where note = $$ $$',
    "select id from invites --\r where lo_export(1,'/tmp/x') is null\n",
    "select id from invites where $a1$'$a1$ <> '' and lo_export(1,'/tmp/x') = 1 --'",
    `select id from invites where U&"pg!005fsleep" UESCAPE '!' (5) is null`,
    'select id from invites where évil(1)',
    'select id from invites /* /* */ where evil() */',
    "select id from invites where note = 'open",
    'delete from invites',
    'with x as (delete from invites returning *) select * from x',
  ])
    assert.equal(wholeRows(text), undefined, text);
});

test('names the queries whose rows it could not read', async () => {
  const whole = 'select id from saved.invites';
  const partly = [
    'select id from saved.invites union all select id from saved.invites',
    'with recursive t as (select id from saved.teams) select * from t',
    'select id from saved.teams where id in (select team_id from saved.invites)',
    'select broken from saved.nowhere',
  ];
  const nothing = [
    'select 1',
    'select extract(year from now())',
    "select trim(both ' ' from $1::text)",
    'select typname from pg_catalog.pg_type',
    'select id from saved.teams where extract(year from now()) > 1',
  ];
  const { unread } = await readRows(
    [whole, ...partly, ...nothing, ...partly].map((text) => ({
      params: text.includes('$1') ? ['x'] : [],
      sql: text,
    })),
  );
  assert.deepEqual(unread, partly);
});
