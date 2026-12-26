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
  readonly bytes: number;
  readonly hasTriggers: boolean;
  /** Tables whose rows the database changes by itself when a row here goes away. */
  readonly follows: readonly string[];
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
select n.nspname as "schema", c.relname as "table", pg_table_size(c.oid)::text as "bytes",
  coalesce((select json_agg(a.attname order by array_position(i.indkey::int2[], a.attnum))::text
    from pg_index i join pg_attribute a on a.attrelid = c.oid and a.attnum = any(i.indkey)
    where i.indrelid = c.oid and i.indisprimary), '[]') as "keys",
  (select json_agg(a.attname order by a.attnum)::text from pg_attribute a
    where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as "columns",
  coalesce((select json_agg(a.attname)::text from pg_attribute a
    where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
      and a.atttypid in ('json'::regtype, 'jsonb'::regtype)), '[]') as "jsons",
  exists (select 1 from pg_trigger t where t.tgrelid = c.oid and not t.tgisinternal) as "triggers",
  coalesce((select json_agg(json_build_array(fn.nspname, f.relname))::text
    from pg_constraint k join pg_class f on f.oid = k.conrelid join pg_namespace fn on fn.oid = f.relnamespace
    where k.confrelid = c.oid and k.contype = 'f'
      and (k.confdeltype in ('c', 'n', 'd') or k.confupdtype in ('c', 'n', 'd'))), '[]') as "follows",
  coalesce((select json_agg(json_build_array(pn.nspname, p.relname))::text
    from pg_constraint k join pg_class p on p.oid = k.confrelid join pg_namespace pn on pn.oid = p.relnamespace
    where k.conrelid = c.oid and k.contype = 'f' and p.oid <> c.oid), '[]') as "parents"
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where c.relkind = 'r' and c.relpersistence <> 't' and n.nspname <> 'information_schema'
  and n.nspname not like 'pg\\_%' and has_table_privilege(c.oid, 'select')
order by pg_table_size(c.oid)`;
/** What the database removes or changes by itself when a row of this table goes away. */
const LINKS = `
select n.nspname as "schema", c.relname as "table", (select json_agg(json_build_array(a.attname, b.attname))::text
    from unnest(k.conkey, k.confkey) as u(own, other)
    join pg_attribute a on a.attrelid = k.conrelid and a.attnum = u.own
    join pg_attribute b on b.attrelid = k.confrelid and b.attnum = u.other) as "pairs"
from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace
where k.contype = 'f' and k.confrelid = $1::text::regclass and k.confdeltype in ('c', 'n', 'd')
  and c.relkind = 'r'`;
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
          hasTriggers: row['triggers'] === true,
          jsons: JSON.parse(String(row['jsons'])) as string[],
          keys: JSON.parse(String(row['keys'])) as string[],
          name,
          parents: list(row['parents']).map(nameOf),
        },
      ];
    }),
  );
}
/** A whole row as JSON. Columns that hold JSON are kept as text, so their own `null` survives. */
const wholeRow = ({ columns, jsons }: Table): string =>
  jsons.length === 0
    ? 'row_to_json(t)::text'
    : `(select row_to_json(y)::text from (select ${columns
        .map(quoteName)
        .map((column, index) =>
          jsons.includes(columns[index] ?? '') ? `t.${column}::text as ${column}` : `t.${column}`,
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

/** The tables that a statement names as its target, at any depth, and whether it may do more. */
export function targetsOf(sql: string): {
  readonly tables: readonly string[];
  readonly mayDoMore: boolean;
} {
  const all = tokens(sql);
  const tables: string[] = [];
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
      if (all[at]?.word === 'only') at += 1;
      const first = all[at];
      if (first === undefined || !/^["a-z_]/iu.test(first.text)) return;
      const second = all[at + 1]?.text === '.' ? all[at + 2] : undefined;
      tables.push(
        second === undefined ? plain(first.text) : `${plain(first.text)}.${plain(second.text)}`,
      );
      // Only `truncate a, b` names more than one.
      at += second === undefined ? 1 : 3;
      if (word !== 'truncate' || all[at]?.text !== ',') return;
      at += 1;
    }
  });
  return {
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
    const { mayDoMore, tables: names } = targetsOf(text);
    isAll ||= mayDoMore;
    for (const name of names) for (const table of tablesNamed(name, tables)) add(table);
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
  const named = new Set(texts.flatMap((text) => targetsOf(text).tables));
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
          if (named.has(name) || named.has(name.slice(name.indexOf('.') + 1)))
            missed.push(shown(name));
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
export async function undo({ changes, database }: Undoable): Promise<void> {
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
          `select attname as "name" from pg_attribute where attrelid = $1::text::regclass and attnum > 0 and not attisdropped and attgenerated = ''`,
          [quoted(name)],
        );
        columns.set(
          name,
          found.map(({ name: column }) => String(column)),
        );
      }
      const isSame = (name: string, a: string, b: string): string =>
        (tables.get(name)?.keys ?? [])
          .map((column) => `${a}.${quoteName(column)} = ${b}.${quoteName(column)}`)
          .join(' and ');
      const given = (name: string): string => {
        const rows = `json_populate_recordset(null::${quoted(name)}, $1::text::json)`;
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

      // The database would take these with it, although they came after the replay.
      for (const [name, rows] of byTable) {
        const added = rows.flatMap(({ after, before }) =>
          before === undefined && after !== undefined ? [after] : [],
        );
        if (added.length === 0) continue;
        for (const link of await query(LINKS, [quoted(name)])) {
          const child = nameOf([String(link['schema']), String(link['table'])]);
          const { keys = [] } = tables.get(child) ?? {};
          const pairs = JSON.parse(String(link['pairs'])) as readonly (readonly [string, string])[];
          const key = keys.map((column) => `t.${quoteName(column)}`).join(', ');
          const pointing = await query(
            `select json_build_array(${key})::text as k from only ${quoted(child)} t where exists (select 1 from ${given(name)} x where ${pairs
              .map(([from, to]) => `t.${quoteName(from)} = x.${quoteName(to)}`)
              .join(' and ')})`,
            [`[${added.join(',')}]`],
          );
          const own = new Set(byTable.get(child)?.map((change) => change.key));
          if (pointing.some(({ k }) => keys.length === 0 || !own.has(String(k))))
            throw new Error(
              `A row in ${shown(child)} points at a row that the replay added to ${shown(name)}, and it has changed since. Nothing was undone.`,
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
            .filter((column) => !keys.includes(column))
            .map((column) => `${quoteName(column)} = x.${quoteName(column)}`);
          if (rows !== undefined && set.length > 0)
            await query(
              `update only ${quoted(name)} t set ${set.join(', ')} from ${given(name)} x where ${isSame(name, 't', 'x')}`,
              [rows],
            );
        }
      };
      const add = async (): Promise<void> => {
        for (const name of ordered) {
          const rows = of(name, ({ after, before }) => (after === undefined ? before : undefined));
          const all = (columns.get(name) ?? []).map(quoteName).join(', ');
          if (rows !== undefined)
            await query(
              `insert into ${quoted(name)} (${all}) overriding system value select ${all} from ${given(name)}`,
              [rows],
            );
        }
      };
      // A new row may hold a unique value of an old one, or an old one may be pointed at again.
      await query('savepoint replayground', []);
      try {
        for (const part of [remove, update, add]) await part();
      } catch {
        await query('rollback to savepoint replayground', []);
        for (const part of [add, update, remove]) await part();
      }
      for (const [name, rows] of byTable) {
        const now = await read(name, rows, '');
        for (const { before, key } of rows)
          if (now.get(key) !== before)
            throw new Error(
              `Something in the database, such as a trigger, changes ${shown(name)} again. Nothing was undone.`,
            );
      }
    }),
  );
}
