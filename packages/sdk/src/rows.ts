// Finds the full rows that a job's queries read, so a saved test can put them back. This only
// runs when a developer replays a job or saves a test. Normal traffic never comes here.
import type { ReadQuery, SavedRow } from '@replayground/protocol';

export type Row = Readonly<Record<string, unknown>>;
type Ask = (sql: string, params: readonly unknown[]) => Promise<readonly Row[]>;

const MAX_SQL = 50_000;
const MAX_ROWS_PER_TABLE = 200;
const MAX_PARENT_ROUNDS = 6;
const WAIT_MS = 4000;

let ask: Ask | undefined;
let isFromWork = false;
/**
 * Called by a driver hook when it knows how to run a query of its own. It has to do that in a
 * read-only transaction, and in the way that lets the database refuse a second statement.
 */
export const canAsk = (how: Ask, isWork: boolean): void => {
  // An app may have more databases. The one that a job or request used is the one to ask.
  if (isWork || !isFromWork) ask = how;
  isFromWork ||= isWork;
};

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
/** `users`, or `billing.invoices` outside the default schema. */
const keyOf = (schema: string | undefined, table: string): string =>
  schema === undefined || schema === 'public' ? table : `${schema}.${table}`;
export const quoteTable = (key: string): string => key.split('.').map(quote).join('.');

/** Words, names, quoted text and brackets. Everything else is a single character. */
const TOKEN =
  /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n\r]*|\/\*[\s\S]*?\*\/|[a-z_][\w$]*|\$\d+|\d[\w.]*|[\s\S]/giu;
const END_OF_FROM = new Set([
  'where',
  'group',
  'having',
  'order',
  'limit',
  'offset',
  'fetch',
  'for',
  'window',
]);
const NOT_AN_ALIAS = new Set([
  ...END_OF_FROM,
  'on',
  'using',
  'join',
  'inner',
  'left',
  'right',
  'full',
  'cross',
  'natural',
  'as',
  'lateral',
]);

interface Token {
  readonly text: string;
  readonly word: string;
  readonly at: number;
  readonly depth: number;
}
export function tokens(sql: string): readonly Token[] {
  const found: Token[] = [];
  let depth = 0;
  for (const { 0: text, index } of sql.matchAll(TOKEN)) {
    if (/^\s/u.test(text) || text.startsWith('--') || text.startsWith('/*')) continue;
    if (text === ')') depth -= 1;
    found.push({ at: index, depth, text, word: text.toLowerCase() });
    if (text === '(') depth += 1;
  }
  return found;
}
const isName = (token: Token | undefined): token is Token =>
  token !== undefined && /^(?:"|[a-z_])/iu.test(token.text);
const nameOf = ({ text }: Token): string =>
  text.startsWith('"') ? text.slice(1, -1).replaceAll('""', '"') : text.toLowerCase();

/** Everything that may stand before a bracket. Any other function could change something. */
const HARMLESS = new Set(
  `abs all and any array as asc avg between bit_length btrim by case cast ceil ceiling char
  char_length coalesce concat concat_ws count cross cube current_date current_setting date date_part
  date_trunc decimal desc distinct else end every except exists extract filter first_value floor from
  full group group_by grouping having ilike in initcap inner intersect interval is join
  json_agg json_array_length json_build_array json_build_object jsonb_agg jsonb_array_elements
  jsonb_array_elements_text jsonb_array_length jsonb_build_array jsonb_build_object jsonb_extract_path
  jsonb_extract_path_text jsonb_object_agg json_object_agg json_extract_path_text lag last_value
  lateral lead least greatest left length like limit lower lpad ltrim make_interval materialized max
  md5 min mod not now ntile nullif numeric octet_length offset on or order over overlay partition
  position power rank dense_rank regexp_match regexp_replace replace right round row row_number
  row_to_json rpad rtrim select similarity split_part sqrt starts_with string_agg string_to_array
  strpos substr substring sum then time timestamp timestamptz to_char to_date to_json to_jsonb
  to_number to_timestamp to_tsquery to_tsvector plainto_tsquery websearch_to_tsquery ts_rank trim
  trunc union unnest upper using values varchar when where with within array_agg array_length
  array_position array_to_string cardinality generate_series`.split(/\s+/u),
);
export const isHarmlessCall = (word: string): boolean => HARMLESS.has(word);
const DISGUISED = /[\\\0]|\$(?:[a-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$|u&["']/iu;
/**
 * Whether this can only read. Recorded SQL may have come from a stranger, so whatever is not
 * understood is not asked. The query also runs in a read-only transaction.
 */
function isPlain(sql: string): boolean {
  // Backslashes, dollar quotes and `U&` change what a text or a name says, and brackets of
  // comments can nest.
  if (sql.length > MAX_SQL || DISGUISED.test(sql)) return false;
  let depth = 0;
  let before: string | undefined;
  for (const { 0: text } of sql.matchAll(TOKEN)) {
    if (/^\s/u.test(text) || text.startsWith('--')) continue;
    if (text.startsWith('/*')) {
      if (text.lastIndexOf('/*') > 0) return false;
      continue;
    }
    const word = text.toLowerCase();
    // One quote or comment mark alone has no end.
    if (text === ';' || text === "'" || text === '"') return false;
    if (/^"?pg_|^"?information_schema/u.test(word) || word === 'into') return false;
    if (text === '(') {
      depth += 1;
      if (before !== undefined && /^["a-z_\u0080-\uffff]/u.test(before) && !HARMLESS.has(before))
        return false;
    } else if (text === ')') depth -= 1;
    if (depth < 0) return false;
    // `other.lower(…)` is not the `lower` that is known to be harmless.
    before = before === '.' ? `"${word}` : word;
  }
  return depth === 0;
}

/**
 * Turns `select id, name from users where …` into one that returns every column of every table
 * in it. Postgres accepts a table's name as a value, so the conditions stay as they were.
 */
export function wholeRows(
  sql: string,
): { readonly sql: string; readonly tables: readonly string[] } | undefined {
  const text = sql.trim().replace(/;\s*$/u, '');
  if (!isPlain(text)) return undefined;
  const all = tokens(text);
  if (all[0]?.word !== 'select') return undefined;
  const top = all.filter(({ depth }) => depth === 0);
  if (top.some(({ word }) => word === 'union' || word === 'intersect' || word === 'except'))
    return undefined;
  const from = top.find(({ word }) => word === 'from');
  if (from === undefined) return undefined;
  const after = top.filter(({ at }) => at > from.at);
  const end = after.find(({ word }) => END_OF_FROM.has(word))?.at ?? text.length;
  // Totals are made of rows, so the rows are what matters.
  const cut = after.find(({ word }) => word === 'group' || word === 'having' || word === 'for')?.at;

  const tables: string[] = [];
  const values: string[] = [];
  const names = after.filter(({ at }) => at < end);
  for (let index = 0; index < names.length; index += 1) {
    const before = names[index - 1]?.word;
    if (index !== 0 && before !== 'join' && before !== ',') continue;
    let next = index;
    if (names[next]?.word === 'only') next += 1;
    const first = names[next];
    // A query in brackets reads tables too, but its rows have no name out here.
    if (!isName(first) || first.word === 'lateral') continue;
    let schema: string | undefined;
    let table = nameOf(first);
    let reference = first.text;
    if (names[next + 1]?.text === '.') {
      const second = names[next + 2];
      if (!isName(second)) continue;
      schema = table;
      table = nameOf(second);
      reference = second.text;
      next += 2;
    }
    if (names[next + 1]?.text === '(') continue;
    if (names[next + 1]?.word === 'as') next += 1;
    const alias = names[next + 1];
    if (isName(alias) && !NOT_AN_ALIAS.has(alias.word)) reference = alias.text;
    values.push(`to_jsonb(${reference})::text as r${tables.length}`);
    tables.push(keyOf(schema, table));
  }
  if (tables.length === 0) return undefined;
  const rest = text.slice(from.at, cut ?? text.length);
  return {
    sql: `select * from (select ${values.join(', ')} ${rest}) replayground limit ${MAX_ROWS_PER_TABLE}`,
    tables,
  };
}

/** Whether a query reads a table of the app, at the top or only in brackets. */
function readsTables(sql: string, isInBrackets: boolean): boolean {
  if (sql.length > MAX_SQL) return true;
  const all = tokens(sql);
  // `extract(year from …)` has a `from` too, but no `select` next to it.
  const selects = new Set<number>();
  return all.some(({ depth, word }, index) => {
    if (word === 'select') selects.add(depth);
    if ((word !== 'from' && word !== 'join') || !selects.has(depth)) return false;
    if (isInBrackets && depth === 0) return false;
    const next = all[index + 1];
    return (
      isName(next) &&
      next.word !== 'lateral' &&
      all[index + 2]?.text !== '(' &&
      !/^"?(?:pg_|information_schema)/u.test(next.word)
    );
  });
}

/** Large numbers would lose digits, so they stay text. Postgres reads them back the same. */
const parseRow = (text: string): SavedRow =>
  JSON.parse(text, ((_: string, value: unknown, context?: { readonly source?: string }) =>
    typeof value === 'number' && String(value) !== context?.source
      ? (context?.source ?? value)
      : value) as (key: string, value: unknown) => unknown) as SavedRow;

const PARENTS = `
select a.attname as "column", rn.nspname as "schema", r.relname as "table", af.attname as "key"
from pg_constraint c
join pg_class r on r.oid = c.confrelid
join pg_namespace rn on rn.oid = r.relnamespace
join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
join pg_attribute af on af.attrelid = c.confrelid and af.attnum = c.confkey[1]
where c.contype = 'f' and array_length(c.conkey, 1) = 1 and c.conrelid = $1::text::regclass`;

interface Link {
  readonly column: string;
  readonly table: string;
  readonly key: string;
}

export async function readRows(reads: readonly ReadQuery[]): Promise<{
  readonly rows: readonly (readonly [table: string, rows: readonly SavedRow[]])[];
  /** Queries whose rows are missing, or not all there. */
  readonly unread: readonly string[];
  /** Whether a driver has shown yet how to ask. */
  readonly isReady: boolean;
}> {
  const run = ask;
  const found = new Map<string, Map<string, SavedRow>>();
  const links = new Map<string, readonly Link[]>();
  const done = new Set<ReadQuery>();
  const unread = (): readonly string[] => [
    ...new Set(
      reads.filter((read) => !done.has(read) && readsTables(read.sql, false)).map(({ sql }) => sql),
    ),
  ];
  if (run === undefined) return { isReady: false, rows: [], unread: unread() };
  const add = (table: string, text: unknown): void => {
    if (typeof text !== 'string') return;
    const rows = found.get(table) ?? new Map<string, SavedRow>();
    found.set(table, rows);
    if (rows.size < MAX_ROWS_PER_TABLE) rows.set(text, parseRow(text));
  };
  const collect = async (): Promise<void> => {
    for (const read of reads) {
      const { sql, params } = read;
      const whole = wholeRows(sql);
      if (whole === undefined) continue;
      try {
        const answer = await run(whole.sql, params);
        for (const row of answer)
          whole.tables.forEach((table, index) => add(table, row[`r${index}`]));
        if (answer.length < MAX_ROWS_PER_TABLE && !readsTables(sql, true)) done.add(read);
      } catch {
        // One query that cannot be asked this way costs its rows, not the whole test.
      }
    }
    // A row cannot be stored without the rows it points at.
    for (let round = 0; round < MAX_PARENT_ROUNDS; round += 1) {
      let grew = false;
      for (const [table, rows] of found) {
        if (!links.has(table)) {
          const answer = await run(PARENTS, [quoteTable(table)]).catch(() => []);
          links.set(
            table,
            answer.map((row) => ({
              column: String(row['column']),
              key: String(row['key']),
              table: keyOf(String(row['schema']), String(row['table'])),
            })),
          );
        }
        for (const { column, key, table: parent } of links.get(table) ?? []) {
          const known = new Set([...(found.get(parent)?.values() ?? [])].map((row) => row[key]));
          const missing = [...rows.values()]
            .map((row) => row[column])
            .filter((value) => value !== null && value !== undefined && !known.has(value));
          if (missing.length === 0) continue;
          const answer = await run(
            `select to_jsonb(t)::text as r0 from ${quoteTable(parent)} t where ${quote(key)}::text in (select jsonb_array_elements_text($1::text::jsonb))`,
            [JSON.stringify([...new Set(missing.map(String))])],
          ).catch(() => []);
          const before = found.get(parent)?.size ?? 0;
          for (const row of answer) add(parent, row['r0']);
          grew ||= (found.get(parent)?.size ?? 0) > before;
        }
      }
      if (!grew) break;
    }
  };
  let timer: NodeJS.Timeout | undefined;
  // A replay waits for this, so a slow database must not hold it up for long.
  await Promise.race([
    collect(),
    new Promise((resolve) => {
      timer = setTimeout(resolve, WAIT_MS);
    }),
  ]);
  clearTimeout(timer);

  const ordered = new Set<string>();
  const place = (table: string, path: readonly string[]): void => {
    if (ordered.has(table) || path.includes(table) || !found.has(table)) return;
    for (const link of links.get(table) ?? []) place(link.table, [...path, table]);
    ordered.add(table);
  };
  for (const table of found.keys()) place(table, []);
  return {
    isReady: true,
    rows: [...ordered].map((table) => [table, [...(found.get(table)?.values() ?? [])]] as const),
    unread: unread(),
  };
}
