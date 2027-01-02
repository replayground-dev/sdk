// Lets a developer take back what a replay changed in Postgres. Before the replay, the rows of the
// database are read once. After it, they are read again, and only the rows that differ are kept,
// encrypted. This never runs for normal traffic. The app's own queries are not touched.
import type { RowChange } from '@replayground/protocol';
import { outside, type Note } from './notes.js';
import { isHarmlessCall, tokens } from './rows.js';

type Query = (
  sql: string,
  params: readonly unknown[],
) => Promise<readonly Readonly<Record<string, unknown>>[]>;
/** Runs `work` in one transaction, on a connection that the app does not share. */
export type Transact = <T>(mode: string, work: (query: Query) => Promise<T>) => Promise<T>;

const MAX_TABLE_BYTES = 16_000_000;
const MAX_TOTAL_BYTES = 48_000_000;
const MAX_CHANGES = 5000;
const MAX_SEALED = 8_000_000;
const WAIT_MS = 4000;
const MAX_TRIES = 5;

let transact: { readonly key: string; readonly run: Transact } | undefined;
let isFromWork = false;
/** The same database in the words of every driver. */
export const databaseKey = (host: unknown, port: unknown, database: unknown): string =>
  [host, port, database]
    .map((part) => String(Array.isArray(part) ? part[0] : part))
    .join(' ')
    .replace(/^(?:localhost|::1) /u, '127.0.0.1 ');
/** Called by a driver hook that knows how to open a connection of its own. */
export function canChange(key: string, run: Transact, isWork: boolean): void {
  if (isWork || !isFromWork) transact = { key, run };
  isFromWork ||= isWork;
  if (isWork && active?.from !== undefined && active.from.key !== key) active.isElsewhere = true;
}

interface Table {
  readonly name: string;
  readonly keys: readonly string[];
  readonly columns: readonly string[];
  /** Columns of type `json` and `jsonb`, whose own `null` is not the `null` of the database. */
  readonly jsons: readonly string[];
  /** Lists, records and types of extensions. As JSON they would lose a part, so they stay text. */
  readonly texts: readonly string[];
  readonly bytes: number;
  readonly hasTriggers: boolean;
  /** Tables whose rows the database changes by itself when a row here goes away. */
  readonly follows: readonly string[];
  /** Tables that inherit from this one. A statement on this table reaches their rows as well. */
  readonly heirs: readonly string[];
  /** Tables that rows here point at. */
  readonly parents: readonly string[];
}
type Rows = ReadonlyMap<string, string>;
interface Before {
  readonly tables: ReadonlyMap<string, Table>;
  readonly rows: ReadonlyMap<string, Rows>;
}
export interface Tracker {
  readonly trackedAs: string;
  /** The queries of the replay. */
  readonly notes: Note[];
  /** Which connection the rows were read with. */
  from: typeof transact;
  before: Promise<Before | undefined> | undefined;
  isElsewhere: boolean;
}
let active: Tracker | undefined;

interface Change {
  readonly table: string;
  readonly key: string;
  readonly before?: string;
  readonly after?: string;
}
export interface Undoable {
  readonly database: string;
  readonly changes: readonly Change[];
}
export interface Changes {
  readonly undo: Undoable;
  readonly rows: readonly (Omit<RowChange, 'key'> & {
    readonly key: Readonly<Record<string, unknown>>;
  })[];
  /** Tables that changed, or may have, and cannot be put back. */
  readonly missed: readonly string[];
}

const TABLES = `
with recursive bases(oid, base) as (
  select oid, oid from pg_type where typtype <> 'd'
  union all select y.oid, b.base from pg_type y join bases b on y.typbasetype = b.oid where y.typtype = 'd')
select n.nspname as "schema", c.relname as "table", pg_table_size(c.oid)::text as "bytes",
  coalesce((select json_agg(a.attname order by array_position(i.indkey::int2[], a.attnum))::text
    from pg_index i join pg_attribute a on a.attrelid = c.oid and a.attnum = any(i.indkey)
    where i.indrelid = c.oid and i.indisprimary), '[]') as "keys",
  (select json_agg(a.attname order by a.attnum)::text from pg_attribute a
    where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as "columns",
  coalesce((select json_agg(a.attname)::text from pg_attribute a join bases b on b.oid = a.atttypid
    where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
      and b.base in ('json'::regtype, 'jsonb'::regtype)), '[]') as "jsons",
  coalesce((select json_agg(a.attname)::text from pg_attribute a join bases b on b.oid = a.atttypid
    join pg_type y on y.oid = b.base
    where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
      and (y.typcategory in ('A', 'C') or y.oid >= 16384)), '[]') as "texts",
  exists (select 1 from pg_trigger t where t.tgrelid = c.oid and not t.tgisinternal) as "triggers",
  coalesce((select json_agg(json_build_array(fn.nspname, f.relname))::text
    from pg_constraint k join pg_class f on f.oid = k.conrelid join pg_namespace fn on fn.oid = f.relnamespace
    where k.confrelid = c.oid and k.contype = 'f'
      and (k.confdeltype in ('c', 'n', 'd') or k.confupdtype in ('c', 'n', 'd'))), '[]') as "follows",
  coalesce((select json_agg(json_build_array(hn.nspname, h.relname))::text
    from pg_inherits i join pg_class h on h.oid = i.inhrelid join pg_namespace hn on hn.oid = h.relnamespace
    where i.inhparent = c.oid), '[]') as "heirs",
  coalesce((select json_agg(json_build_array(pn.nspname, p.relname))::text
    from pg_constraint k join pg_class p on p.oid = k.confrelid join pg_namespace pn on pn.oid = p.relnamespace
    where k.conrelid = c.oid and k.contype = 'f' and p.oid <> c.oid), '[]') as "parents"
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where c.relkind = 'r' and c.relpersistence <> 't' and n.nspname <> 'information_schema'
  and n.nspname not like 'pg\\_%' and has_table_privilege(c.oid, 'select')
order by pg_table_size(c.oid)`;
/** What the database removes or changes by itself when a row of this table goes away or changes. */
const LINKS = `
select k.confdeltype in ('c', 'n', 'd') as "onDelete", k.confupdtype in ('c', 'n', 'd') as "onUpdate",
  n.nspname as "schema", c.relname as "table", (select json_agg(json_build_array(a.attname, b.attname))::text
    from unnest(k.conkey, k.confkey) as u(own, other)
    join pg_attribute a on a.attrelid = k.conrelid and a.attnum = u.own
    join pg_attribute b on b.attrelid = k.confrelid and b.attnum = u.other) as "pairs"
from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace
where k.contype = 'f' and k.confrelid = $1::text::regclass
  and (k.confdeltype in ('c', 'n', 'd') or k.confupdtype in ('c', 'n', 'd'))
  and c.relkind = 'r'`;
/**
 * Every link from or to a table, or the table that it is a part of. The database also keeps one for
 * each part, which alone says nothing. Links that it never checked are left out.
 */
const LINKS_OF = `
select n.nspname as "schema", c.relname as "table", pn.nspname as "toSchema", p.relname as "toTable",
  c.relkind = 'p' as "isParted", p.relkind = 'p' as "toParted",
  (select json_agg(json_build_array(a.attname, b.attname))::text
    from unnest(k.conkey, k.confkey) as u(own, other)
    join pg_attribute a on a.attrelid = k.conrelid and a.attnum = u.own
    join pg_attribute b on b.attrelid = k.confrelid and b.attnum = u.other) as "pairs"
from pg_constraint k
  join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace
  join pg_class p on p.oid = k.confrelid join pg_namespace pn on pn.oid = p.relnamespace
where k.contype = 'f' and k.convalidated and k.conparentid = 0 and exists (
  select 1 from (select $1::text::regclass as relid
    union select a.relid from pg_partition_ancestors($1::text::regclass) a) own
  where own.relid in (k.conrelid, k.confrelid))`;
/** What this transaction has written so far, also through triggers. */
const WRITTEN = `
select schemaname as "schema", relname as "table", n_tup_ins::text as "added",
  n_tup_upd::text as "updated", n_tup_del::text as "removed"
from pg_stat_xact_user_tables where n_tup_ins + n_tup_upd + n_tup_del > 0`;
const DATABASE = `select current_database() || ' ' || (select oid from pg_database where datname = current_database()) as "name"`;

const nameOf = ([schema, table]: readonly [string, string]): string => `${schema}.${table}`;
const quoteName = (name: string): string => `"${name.replaceAll('"', '""')}"`;
/** A name may have a dot in it, so the first one ends the schema. */
const quoted = (name: string): string => {
  const at = name.indexOf('.');
  return `${quoteName(name.slice(0, at))}.${quoteName(name.slice(at + 1))}`;
};
const list = (text: unknown): readonly (readonly [string, string])[] =>
  JSON.parse(String(text)) as readonly (readonly [string, string])[];

async function readTables(query: Query): Promise<ReadonlyMap<string, Table>> {
  return new Map(
    (await query(TABLES, [])).map((row) => {
      const name = nameOf([String(row['schema']), String(row['table'])]);
      return [
        name,
        {
          bytes: Number(row['bytes']),
          columns: JSON.parse(String(row['columns'] ?? '[]')) as string[],
          follows: list(row['follows']).map(nameOf),
          heirs: list(row['heirs']).map(nameOf),
          hasTriggers: row['triggers'] === true,
          jsons: JSON.parse(String(row['jsons'])) as string[],
          keys: JSON.parse(String(row['keys'])) as string[],
          name,
          parents: list(row['parents']).map(nameOf),
          texts: JSON.parse(String(row['texts'])) as string[],
        },
      ];
    }),
  );
}
/**
 * A whole row as JSON. Columns that hold JSON are kept as text, so their own `null` survives, and
 * so are lists and records, which may hold JSON and have numbers that JSON has no place for.
 * `t.*` is always the row, while `t` alone is a column in a table that has one with that name.
 */
const wholeRow = ({ columns, jsons, texts }: Table): string =>
  jsons.length + texts.length === 0
    ? 'row_to_json(t.*)::text'
    : `(select row_to_json(y.*)::text from (select ${columns
        .map(quoteName)
        .map((column, index) =>
          [...jsons, ...texts].includes(columns[index] ?? '')
            ? `t.${column}::text as ${column}`
            : `t.${column}`,
        )
        .join(', ')}) y)`;
async function readRowsOf(query: Query, table: Table): Promise<Rows> {
  const { keys, name } = table;
  const key = keys.map((column) => `t.${quoteName(column)}`).join(', ');
  const rows = await query(
    `select json_build_array(${key})::text as k, ${wholeRow(table)} as r from only ${quoted(name)} t`,
    [],
  );
  return new Map(rows.map(({ k, r }) => [String(k), String(r)]));
}

async function readBefore(run: Transact): Promise<Before | undefined> {
  const deadline = Date.now() + WAIT_MS;
  for (let tries = 1; ; tries += 1) {
    try {
      return await readAll(run, deadline);
    } catch (error) {
      // A table can be dropped between the list and its turn, such as by a migration or a test.
      if (tries === MAX_TRIES || Date.now() > deadline) throw error;
    }
  }
}
function readAll(run: Transact, deadline: number): Promise<Before | undefined> {
  return run('isolation level repeatable read read only', async (query) => {
    await query(`set local statement_timeout = ${WAIT_MS}`, []);
    const tables = await readTables(query);
    const rows = new Map<string, Rows>();
    let total = 0;
    for (const table of tables.values()) {
      total += table.bytes;
      if (table.keys.length === 0) continue;
      if (table.bytes > MAX_TABLE_BYTES || total > MAX_TOTAL_BYTES) break;
      // A replay waits for this, so a slow database must not hold it up for long.
      if (Date.now() > deadline) return undefined;
      rows.set(table.name, await readRowsOf(query, table));
    }
    return { rows, tables };
  });
}

/** Starts to watch one replay. The next request or job that asks for this key is the replay. */
export async function track(key: string): Promise<void> {
  active = {
    before: undefined,
    isElsewhere: false,
    from: undefined,
    notes: [],
    trackedAs: key,
  };
  await getReady();
}
export const stopTracking = (key: string): void => {
  if (active?.trackedAs === key) active = undefined;
};
/**
 * A process that has just started may not know its database yet. A driver hook calls this again
 * when the app connects, before the app can change anything.
 */
export function getReady(): Promise<unknown> | undefined {
  if (active === undefined || active.before !== undefined || transact === undefined)
    return active?.before;
  const { run } = transact;
  active.from = transact;
  active.before = outside(() => readBefore(run)).catch(() => undefined);
  return active.before;
}

export const isTracking = (): boolean => active !== undefined;

/** The request or job has started. Its queries are kept from here on. */
export function takeTracker(key: string): Tracker | undefined {
  return active?.trackedAs === key ? active : undefined;
}

/**
 * The tables that a statement names as its target, at any depth, and whether it may do more.
 * `deep` are those whose heirs it reaches as well, which is all but new rows.
 */
export function targetsOf(sql: string): {
  readonly tables: readonly string[];
  readonly deep: readonly string[];
  readonly mayDoMore: boolean;
} {
  const all = tokens(sql);
  const tables: string[] = [];
  const deep: string[] = [];
  const plain = (text: string): string =>
    text.startsWith('"') ? text.slice(1, -1).replaceAll('""', '"') : text.toLowerCase();
  all.forEach(({ word }, index) => {
    const [before, next] = [all[index - 1]?.word, all[index + 1]?.word];
    let at: number;
    if (word === 'into' && (before === 'insert' || before === 'merge')) at = index + 1;
    else if (word === 'from' && before === 'delete') at = index + 1;
    // Not `for update`, and not the action in `on conflict do update set`.
    else if (word === 'update' && next !== 'set' && !['for', 'key', 'do'].includes(before ?? ''))
      at = index + 1;
    else if (word === 'truncate') at = next === 'table' ? index + 2 : index + 1;
    else return;
    for (;;) {
      const isOnly = all[at]?.word === 'only';
      if (isOnly) at += 1;
      const first = all[at];
      if (first === undefined || !/^["a-z_]/iu.test(first.text)) return;
      const second = all[at + 1]?.text === '.' ? all[at + 2] : undefined;
      const name =
        second === undefined ? plain(first.text) : `${plain(first.text)}.${plain(second.text)}`;
      tables.push(name);
      if (!isOnly && (word !== 'into' || before === 'merge')) deep.push(name);
      // Only `truncate a, b` names more than one.
      at += second === undefined ? 1 : 3;
      if (word !== 'truncate' || all[at]?.text !== ',') return;
      at += 1;
    }
  });
  return {
    deep,
    mayDoMore:
      /^(?:call|do|create|alter|drop|copy|execute)$/u.test(all[0]?.word ?? '') ||
      // It also empties every table that points at this one.
      (all[0]?.word === 'truncate' && all.some(({ word }) => word === 'cascade')) ||
      all.some(
        ({ text, word }, index) =>
          all[index + 1]?.text === '(' &&
          /^["a-z_]/iu.test(text) &&
          // `other.lower(…)` is not the `lower` that is known to be harmless.
          (!isHarmlessCall(word) || all[index - 1]?.text === '.') &&
          // The columns of `insert into invites (…)` and `insert into billing.invites (…)`.
          !['into', 'as'].includes(all[index - 1]?.word ?? '') &&
          !(all[index - 1]?.text === '.' && all[index - 3]?.word === 'into') &&
          !/^(?:gen_random_uuid|nextval|currval|conflict|key|uuid_generate_v\d\w*)$/u.test(word),
      ),
    tables,
  };
}

const tablesNamed = (name: string, tables: ReadonlyMap<string, Table>): readonly Table[] =>
  [...tables.values()].filter(
    (table) => table.name === name || table.name.slice(table.name.indexOf('.') + 1) === name,
  );
/** The tables with this name and all that inherit from them. */
function withHeirs(name: string, tables: ReadonlyMap<string, Table>): ReadonlySet<Table> {
  const found = new Set(tablesNamed(name, tables));
  // A set also visits what is added on the way.
  for (const { heirs } of found)
    for (const heir of heirs) {
      const next = tables.get(heir);
      if (next !== undefined) found.add(next);
    }
  return found;
}
function touched(
  texts: readonly string[],
  tables: ReadonlyMap<string, Table>,
): ReadonlySet<string> {
  const found = new Set<string>();
  let isAll = false;
  const add = (table: Table): void => {
    if (found.has(table.name)) return;
    found.add(table.name);
    // A trigger can write anywhere.
    isAll ||= table.hasTriggers;
    for (const name of table.follows) {
      const next = tables.get(name);
      if (next !== undefined) add(next);
    }
  };
  for (const text of texts) {
    const { deep, mayDoMore, tables: names } = targetsOf(text);
    isAll ||= mayDoMore;
    for (const name of names) for (const table of tablesNamed(name, tables)) add(table);
    for (const name of deep) for (const table of withHeirs(name, tables)) add(table);
  }
  return isAll ? new Set(tables.keys()) : found;
}

const shown = (name: string): string => (name.startsWith('public.') ? name.slice(7) : name);

/** What the replay changed. Nothing when it changed nothing, or when that cannot be told. */
export async function finishTracking(tracker: Tracker): Promise<Changes | undefined> {
  if (active === tracker) active = undefined;
  const before = await tracker.before;
  const run = tracker.from;
  if (before === undefined || run === undefined) return undefined;
  const texts = tracker.notes.map((note) => String(note.pack(note.source, note.result)[0]));
  const names = touched(texts, before.tables);
  const named = new Set(
    texts.flatMap((text) => {
      const { deep, tables } = targetsOf(text);
      return [
        ...tables.flatMap((name) => tablesNamed(name, before.tables)),
        ...deep.flatMap((name) => [...withHeirs(name, before.tables)]),
      ].map(({ name }) => name);
    }),
  );
  // A view, or a table in parts. The rows it wrote have other names, so they are not looked for.
  const unknown = tracker.notes.flatMap((note, index) =>
    note.failed
      ? []
      : targetsOf(texts[index] ?? '').tables.filter(
          (name) => tablesNamed(name, before.tables).length === 0,
        ),
  );
  if (names.size === 0 && unknown.length === 0 && !tracker.isElsewhere) return undefined;
  return outside(() =>
    run.run('isolation level repeatable read read only', async (query) => {
      const changes: Change[] = [];
      const missed = [...new Set(unknown.map(shown))];
      if (tracker.isElsewhere) missed.push('another database');
      for (const name of names) {
        const table = before.tables.get(name);
        const old = before.rows.get(name);
        if (table === undefined) continue;
        if (old === undefined) {
          if (named.has(name)) missed.push(shown(name));
          continue;
        }
        const now = await readRowsOf(query, table);
        for (const [key, after] of now) {
          const was = old.get(key);
          if (was !== after)
            changes.push({
              after,
              key,
              table: name,
              ...(was === undefined ? {} : { before: was }),
            });
        }
        for (const [key, was] of old)
          if (!now.has(key)) changes.push({ before: was, key, table: name });
      }
      // Rows that went away with a removed one, from a table that was too large to read or that
      // has no key. Undo cannot bring them back, so it says so.
      for (const { after, table } of changes)
        if (after === undefined)
          for (const name of before.tables.get(table)?.follows ?? [])
            if (!before.rows.has(name) && !missed.includes(shown(name))) missed.push(shown(name));
      if (changes.length === 0 && missed.length === 0) return undefined;
      const size = changes.reduce(
        (sum, { after = '', before: was = '' }) => sum + after.length + was.length,
        0,
      );
      if (changes.length > MAX_CHANGES || size > MAX_SEALED)
        return {
          missed: [...new Set(changes.map(({ table }) => shown(table)))],
          rows: [],
          undo: { changes: [], database: '' },
        };
      const [database] = await query(DATABASE, []);
      return {
        missed,
        rows: changes.map(({ after, before: was, key, table }) => {
          const values = JSON.parse(key) as readonly unknown[];
          return {
            change: was === undefined ? 'added' : after === undefined ? 'removed' : 'updated',
            key: Object.fromEntries(
              (before.tables.get(table)?.keys ?? []).map((column, index) => [
                column,
                values[index],
              ]),
            ),
            table: shown(table),
          } as const;
        }),
        undo: { changes, database: String(database?.['name']) },
      };
    }),
  );
}

export class NotReadyError extends Error {}

/** Puts every row back, or none of them. */
export async function undo(what: Undoable): Promise<void> {
  let problem: unknown;
  let denied: unknown;
  // Each way gets a transaction of its own. Some drivers give up on one after its first error.
  for (let way = 0; ; way += 1) {
    const state = { hasBegun: false, ways: 0 };
    try {
      return await undoIn(what, way, state);
    } catch (error) {
      if (!state.hasBegun) throw error;
      // Only some database users may skip triggers, and that says nothing about the rows.
      if ((error as { readonly code?: unknown }).code === '42501') denied ??= error;
      else problem = error;
      if (way + 1 >= state.ways) throw problem ?? denied;
    }
  }
}
async function undoIn(
  { changes, database }: Undoable,
  way: number,
  state: { hasBegun: boolean; ways: number },
): Promise<void> {
  const run = transact;
  if (run === undefined)
    throw new NotReadyError(
      'The app has not used its database since it started. Use it once, then undo.',
    );
  await outside(() =>
    run.run('read write', async (query) => {
      const [here] = await query(DATABASE, []);
      if (String(here?.['name']) !== database)
        throw new NotReadyError('The app is connected to a different database now.');
      await query('set constraints all deferred', []);
      const tables = await readTables(query);
      const columns = new Map<string, readonly string[]>();
      /** Columns that the database numbers by itself. They can be inserted, but never updated. */
      const numbered = new Set<string>();
      const byTable = new Map<string, Change[]>();
      for (const change of changes) {
        const known = byTable.get(change.table);
        if (known === undefined) byTable.set(change.table, [change]);
        else known.push(change);
      }
      for (const name of byTable.keys()) {
        if (!tables.has(name))
          throw new Error(`The table ${shown(name)} is gone, so nothing was undone.`);
        const found = await query(
          `select attname as "name", attidentity = 'a' as "isNumbered" from pg_attribute where attrelid = $1::text::regclass and attnum > 0 and not attisdropped and attgenerated = ''`,
          [quoted(name)],
        );
        columns.set(
          name,
          found.map(({ name: column }) => String(column)),
        );
        for (const { isNumbered, name: column } of found)
          if (isNumbered === true) numbered.add(`${name} ${String(column)}`);
      }
      const isSame = (name: string, a: string, b: string): string =>
        (tables.get(name)?.keys ?? [])
          .map((column) => `${a}.${quoteName(column)} = ${b}.${quoteName(column)}`)
          .join(' and ');
      const given = (name: string, param = '$1'): string => {
        const rows = `json_populate_recordset(null::${quoted(name)}, ${param}::text::json)`;
        const { columns: all = [], jsons = [] } = tables.get(name) ?? {};
        if (jsons.length === 0) return rows;
        const read = all.map((column) => {
          const named = quoteName(column);
          return jsons.includes(column) ? `(g.${named} #>> '{}')::json as ${named}` : `g.${named}`;
        });
        return `(select ${read.join(', ')} from ${rows} g)`;
      };
      const read = async (name: string, rows: readonly Change[], lock: string): Promise<Rows> => {
        const table = tables.get(name);
        if (table === undefined) return new Map();
        const { keys } = table;
        const key = keys.map((column) => `t.${quoteName(column)}`).join(', ');
        const found = await query(
          `select json_build_array(${key})::text as k, ${wholeRow(table)} as r from only ${quoted(name)} t where exists (select 1 from ${given(name)} x where ${isSame(name, 't', 'x')}) ${lock}`,
          [`[${rows.map(({ after, before }) => after ?? before).join(',')}]`],
        );
        return new Map(found.map(({ k, r }) => [String(k), String(r)]));
      };
      for (const [name, rows] of byTable) {
        const now = await read(name, rows, 'for update');
        for (const { after, key } of rows)
          if (now.get(key) !== after)
            throw new Error(
              `A row in ${shown(name)} has changed since the replay, so nothing was undone.`,
            );
      }

      // The database would remove or change these as well, although they came after the replay.
      for (const [name, rows] of byTable) {
        const added = rows.flatMap(({ after, before }) =>
          before === undefined && after !== undefined ? [after] : [],
        );
        const updated = rows.filter(
          ({ after, before }) => before !== undefined && after !== undefined,
        );
        if (added.length + updated.length === 0) continue;
        for (const link of await query(LINKS, [quoted(name)])) {
          const child = nameOf([String(link['schema']), String(link['table'])]);
          const { keys = [] } = tables.get(child) ?? {};
          const pairs = JSON.parse(String(link['pairs'])) as readonly (readonly [string, string])[];
          const key = keys.map((column) => `t.${quoteName(column)}`).join(', ');
          const own = new Set(byTable.get(child)?.map((change) => change.key));
          const points = pairs
            .map(([from, to]) => `t.${quoteName(from)} = x.${quoteName(to)}`)
            .join(' and ');
          const differs = pairs
            .map(([, to]) => `x.${quoteName(to)} is distinct from y.${quoteName(to)}`)
            .join(' or ');
          const refuse = async (from: string, params: readonly string[], did: string) => {
            const pointing = await query(
              `select json_build_array(${key})::text as k from only ${quoted(child)} t where exists (select 1 from ${from})`,
              params,
            );
            if (pointing.some(({ k }) => keys.length === 0 || !own.has(String(k))))
              throw new Error(
                `A row in ${shown(child)} points at a row that the replay ${did} ${shown(name)}, and it has changed since. Nothing was undone.`,
              );
          };
          if (link['onDelete'] === true && added.length > 0)
            await refuse(`${given(name)} x where ${points}`, [`[${added.join(',')}]`], 'added to');
          if (link['onUpdate'] === true && updated.length > 0)
            await refuse(
              `${given(name)} x join ${given(name, '$2')} y on ${isSame(name, 'x', 'y')} where ${points} and (${differs})`,
              [
                `[${updated.map(({ after }) => after).join(',')}]`,
                `[${updated.map(({ before }) => before).join(',')}]`,
              ],
              'changed in',
            );
        }
      }

      // Rows that others point at are added first and removed last.
      const ordered: string[] = [];
      const place = (name: string, path: readonly string[]): void => {
        if (ordered.includes(name) || path.includes(name)) return;
        for (const parent of tables.get(name)?.parents ?? []) place(parent, [...path, name]);
        ordered.push(name);
      };
      for (const name of byTable.keys()) place(name, []);
      const of = (
        name: string,
        pick: (change: Change) => string | undefined,
      ): string | undefined => {
        const rows = (byTable.get(name) ?? []).flatMap((change) => pick(change) ?? []);
        return rows.length === 0 ? undefined : `[${rows.join(',')}]`;
      };
      const remove = async (): Promise<void> => {
        for (const name of ordered.toReversed()) {
          const rows = of(name, ({ after, before }) => (before === undefined ? after : undefined));
          if (rows !== undefined)
            await query(
              `delete from only ${quoted(name)} t using ${given(name)} x where ${isSame(name, 't', 'x')}`,
              [rows],
            );
        }
      };
      const update = async (): Promise<void> => {
        for (const name of ordered) {
          const rows = of(name, ({ after, before }) => (after === undefined ? undefined : before));
          const { keys = [] } = tables.get(name) ?? {};
          const set = (columns.get(name) ?? [])
            .filter((column) => !keys.includes(column) && !numbered.has(`${name} ${column}`))
            .map((column) => `${quoteName(column)} = x.${quoteName(column)}`);
          if (rows !== undefined && set.length > 0)
            await query(
              `update only ${quoted(name)} t set ${set.join(', ')} from ${given(name)} x where ${isSame(name, 't', 'x')}`,
              [rows],
            );
        }
      };
      const insert = async (
        name: string,
        pick: (change: Change) => string | undefined,
      ): Promise<void> => {
        const rows = of(name, pick);
        const all = (columns.get(name) ?? []).map(quoteName).join(', ');
        if (rows !== undefined)
          await query(
            `insert into ${quoted(name)} (${all}) overriding system value select ${all} from ${given(name)}`,
            [rows],
          );
      };
      const add = async (): Promise<void> => {
        for (const name of ordered)
          await insert(name, ({ after, before }) => (after === undefined ? before : undefined));
      };
      const check = async (): Promise<void> => {
        for (const [name, rows] of byTable) {
          const now = await read(name, rows, '');
          for (const { before, key } of rows)
            if (now.get(key) !== before)
              throw new Error(
                `Something in the database, such as a trigger, changes ${shown(name)} again. Nothing was undone.`,
              );
        }
      };
      /**
       * Two rows that swapped a unique value, rows that point at each other, and tables with a
       * trigger. No order of plain statements puts these back, so the rows are written the way a
       * copy of a database is, without triggers. That skips the links as well, so they are checked.
       */
      const replace = async (): Promise<void> => {
        await query('set local session_replication_role = replica', []);
        for (const name of byTable.keys()) {
          const rows = of(name, ({ after }) => after);
          if (rows !== undefined)
            await query(
              `delete from only ${quoted(name)} t using ${given(name)} x where ${isSame(name, 't', 'x')}`,
              [rows],
            );
        }
        for (const name of byTable.keys()) await insert(name, ({ before }) => before);
        await query('set local session_replication_role = origin', []);
        for (const name of byTable.keys())
          for (const link of await query(LINKS_OF, [quoted(name)])) {
            const pairs = JSON.parse(String(link['pairs'])) as readonly (readonly [
              string,
              string,
            ])[];
            const child = nameOf([String(link['schema']), String(link['table'])]);
            const parent = nameOf([String(link['toSchema']), String(link['toTable'])]);
            // A link never counts the rows of heirs. Only a table in parts has all its rows there.
            const only = (isParted: unknown): string => (isParted === true ? '' : 'only ');
            const lost = await query(
              `select 1 as "lost" from ${only(link['isParted'])}${quoted(child)} t where ${pairs
                .map(([from]) => `t.${quoteName(from)} is not null`)
                .join(
                  ' and ',
                )} and not exists (select 1 from ${only(link['toParted'])}${quoted(parent)} x where ${pairs
                .map(([from, to]) => `t.${quoteName(from)} = x.${quoteName(to)}`)
                .join(' and ')}) limit 1`,
              [],
            );
            if (lost.length > 0)
              throw new Error(
                `A row in ${shown(child)} would point at nothing in ${shown(parent)}. Nothing was undone.`,
              );
          }
      };
      /** A trigger may have written more, such as a line in a log, which nobody would take back. */
      const checkOthers = async (): Promise<void> => {
        for (const row of await query(WRITTEN, [])) {
          const name = nameOf([String(row['schema']), String(row['table'])]);
          const own = byTable.get(name) ?? [];
          const count = (isOwn: (change: Change) => boolean): number => own.filter(isOwn).length;
          if (
            Number(row['added']) > count(({ after }) => after === undefined) ||
            Number(row['removed']) > count(({ before }) => before === undefined) ||
            // A link may have updated a row of the replay before its own turn came.
            (Number(row['updated']) > count(({ after, before }) => Boolean(after && before)) &&
              (own.length === 0 || tables.get(name)?.hasTriggers === true))
          )
            throw new Error(
              `A trigger in the database writes to ${shown(name)} when rows are put back. Nothing was undone.`,
            );
        }
      };
      // A new row may hold a unique value of an old one, or an old one may be pointed at again.
      const hasTriggers = [...byTable.keys()].some((name) => tables.get(name)?.hasTriggers);
      const plain = [
        [remove, update, add, checkOthers],
        [add, update, remove, checkOthers],
      ];
      const ways = hasTriggers ? [[replace], ...plain] : [...plain, [replace]];
      state.ways = ways.length;
      state.hasBegun = true;
      for (const part of ways[way] ?? []) await part();
      await check();
    }),
  );
}
