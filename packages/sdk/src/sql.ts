import {
  HIDDEN,
  isCodeName,
  isIdName,
  isLoginCode,
  isUuid,
  isSecretName,
  markColumns,
  maskText,
  maskValue,
  unmarkColumns,
} from './mask.js';

export interface QueryDescription {
  readonly title: string;
  readonly table?: string;
  readonly write: boolean;
  /** Positions of values stored in or compared with a secret column. */
  readonly secret: ReadonlySet<number>;
  /** Positions of ids such as `session_id`, which are hidden unless they are a UUID. */
  readonly ids: ReadonlySet<number>;
  /** Positions that belong to a column named `code`, where the value decides. */
  readonly codes: ReadonlySet<number>;
  /** Later positions were not looked at, and this query has secrets. */
  readonly unread: number;
  /** Places of secret columns in an insert, for drivers that take whole rows as one value. */
  readonly columns: ReadonlySet<number>;
}
/** Longer SQL is made by a program, and reading all of it would cost more than it tells. */
const MAX_SQL = 50_000;

const NAME = String.raw`(?:"?[\w$]+"?\.)?"?([\w$]+)"?`;
const VERBS: Readonly<Record<string, readonly [find: RegExp, word: string]>> = {
  delete: [new RegExp(String.raw`\bdelete\s+from\s+${NAME}`, 'iu'), 'Deleted from'],
  insert: [new RegExp(String.raw`\binsert\s+into\s+${NAME}`, 'iu'), 'Added to'],
  select: [new RegExp(String.raw`\bfrom\s+${NAME}`, 'iu'), 'Read'],
  update: [new RegExp(String.raw`\bupdate\s+(?:only\s+)?${NAME}`, 'iu'), 'Updated'],
};
const TRANSACTION: Readonly<Record<string, string>> = {
  begin: 'Started a transaction',
  commit: 'Saved the transaction',
  release: 'Finished a savepoint',
  rollback: 'Undid the transaction',
  savepoint: 'Set a savepoint',
  start: 'Started a transaction',
};

type Range = readonly [from: number, to: number];
/** Where each value of each row stands in `values (…), (…)`. One pass, whatever the text is. */
function insertedRows(
  sql: string,
  isMysql: boolean,
): { readonly names: readonly string[]; readonly rows: readonly (readonly Range[])[] } | undefined {
  const insert =
    /\b(?:insert|replace)\s+(?:ignore\s+)?into\s+[^(]{1,300}\(([^)]*)\)[^(]{0,100}?\bvalues?\b/iu.exec(
      sql,
    );
  if (insert === null) return undefined;
  const names = (insert[1] ?? '').split(',').map((name) => name.trim().replaceAll(/["`]/gu, ''));
  const rows: Range[][] = [];
  let row: Range[] = [];
  let from = 0;
  let depth = 0;
  for (let index = insert.index + insert[0].length; index < sql.length; index += 1) {
    const char = sql[index];
    if (char === "'" || char === '"') {
      index += 1;
      // Only MySQL lets a backslash keep a quote inside the text.
      while (index < sql.length && sql[index] !== char)
        index += isMysql && sql[index] === '\\' ? 2 : 1;
    } else if (char === '(') {
      depth += 1;
      if (depth === 1) {
        row = [];
        from = index + 1;
      }
    } else if (depth === 1 && (char === ',' || char === ')')) {
      row.push([from, index]);
      from = index + 1;
      if (char === ')') rows.push(row);
    }
    if (char === ')') depth -= 1;
  }
  // The text may have been cut in the middle of a value.
  if (depth > 0) rows.push([...row, [from, sql.length]]);
  return { names, rows };
}

const TOKEN =
  /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|\be'(?:[^'\\]|\\[\s\S]|'')*(?:'|$)|'(?:[^']|'')*(?:'|$)|\$([a-z_]*)\$[\s\S]*?(?:\$\1\$|$)|\$\d+|"(?:[^"]|"")*(?:"|$)|`[^`]*(?:`|$)|[\p{L}_][\p{L}\p{N}_$]*|\d[\w.]*|#>>?|->>?|[^\s]/giu;
const TOKEN_MYSQL =
  /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^'\\]|\\[\s\S]|'')*(?:'|$)|"(?:[^"\\]|\\[\s\S]|"")*(?:"|$)|`[^`]*(?:`|$)|[\p{L}_][\p{L}\p{N}_$]*|\d[\w.]*|->>?|[^\s]/giu;
/** Each of these starts a new comparison, assignment or item. */
const STARTS = new Set(
  'where set on having limit offset returning group order values join using union except intersect do select from with into window fetch'.split(
    ' ',
  ),
);
/** What stands after these only picks rows. It says nothing about what a query gives back. */
const PICKS_ROWS = new Set(['where', 'having', 'on', 'limit', 'offset']);
const STATEMENTS = new Set(['select', 'with', 'insert', 'update', 'delete']);

/** 3 for the name of a secret, 2 for an id such as `session_id`, 1 for `code`, 0 for the rest. */
type Level = 0 | 1 | 2 | 3;
interface Value {
  readonly position: number;
  readonly from: number;
  readonly to: number;
}
interface Frame {
  level: Level;
  values: Value[];
  /** What a query in brackets gives back belongs to what it is compared with. */
  picked: Value[];
  pickedLevel: Level;
  /** What the brackets as a whole are compared with. */
  inherited: Level;
  readonly isStatement: boolean;
  /** `json_build_object('name', value)` and its likes. */
  readonly isObject: boolean;
  isPicking: boolean;
  clause: string;
  item: number;
  cases: number;
  isBetween: boolean;
}
const ID = 2;
const SECRET = 3;
function levelOf(name: string): Level {
  if (isSecretName(name)) return isIdName(name.replaceAll(/["`]/gu, '')) ? ID : SECRET;
  return isCodeName(name) ? 1 : 0;
}
/** Whether a value has to be hidden, next to a name of this level. */
const hides = (level: Level, value: unknown): boolean =>
  level === SECRET || (level === ID && !isUuid(value)) || (level === 1 && isLoginCode(value));
const higher = (a: Level, b: Level): Level => (a > b ? a : b);
/** Moves the shorter list into the longer one, so deep brackets stay cheap. */
function joined(a: Value[], b: Value[]): Value[] {
  const [long, short] = a.length < b.length ? [b, a] : [a, b];
  for (const value of short) long.push(value);
  return long;
}

/**
 * Finds the values that share a comparison or an assignment with a secret column, wherever
 * they stand in it: `$1 = password`, `lower(token) = lower($1)`, `password = crypt($1, password)`.
 * Too much is hidden rather than too little.
 */
interface SecretValues {
  readonly secret: Value[];
  readonly ids: Value[];
  readonly codes: Value[];
}
function secretValues(sql: string, isMysql: boolean): SecretValues {
  const found: SecretValues = { codes: [], ids: [], secret: [] };
  const tokens = [...sql.matchAll(isMysql ? TOKEN_MYSQL : TOKEN)].filter(
    ({ 0: text }) => !text.startsWith('--') && !text.startsWith('/*'),
  );
  const insert = /\binsert\s+into\s+[^(]{1,300}\(([^)]*)\)/iu.exec(sql);
  const names = (insert?.[1] ?? '').split(',').map((name) => levelOf(name.trim()));
  const afterNames = insert === null ? Infinity : insert.index + insert[0].length;

  const open = (isStatement: boolean, inherited: Level, isObject = false): Frame => ({
    cases: 0,
    clause: '',
    inherited,
    isBetween: false,
    isObject,
    isPicking: false,
    isStatement,
    item: 0,
    level: inherited,
    picked: [],
    pickedLevel: 0,
    values: [],
  });
  const stack: Frame[] = [];
  let frame = open(true, 0);
  const settle = (at: number): void => {
    if (frame.isPicking && at > afterNames)
      frame.level = higher(frame.level, names[frame.item] ?? 0);
    if (frame.level > 0) {
      const list =
        frame.level === SECRET ? found.secret : frame.level === ID ? found.ids : found.codes;
      for (const value of frame.values) list.push(value);
    }
    if (frame.isPicking) {
      frame.pickedLevel = higher(frame.pickedLevel, frame.level);
      frame.picked = joined(frame.picked, frame.values);
    }
    frame.values = [];
    frame.level = frame.inherited;
  };

  tokens.forEach(({ 0: text, index }, at) => {
    const word = text.toLowerCase();
    const before = tokens[at - 1]?.[0];
    const after = tokens[at + 1]?.[0];
    if (text === '(') {
      stack.push(frame);
      frame = open(
        STATEMENTS.has(after?.toLowerCase() ?? ''),
        frame.level,
        /^json\w*_object$/iu.test(before ?? ''),
      );
      return;
    }
    if (text === ')') {
      const parent = stack.pop();
      if (parent === undefined) return;
      if (frame.isPicking || PICKS_ROWS.has(frame.clause)) settle(index);
      parent.level = higher(parent.level, higher(frame.level, frame.pickedLevel));
      parent.values = joined(parent.values, joined(frame.values, frame.picked));
      frame = parent;
      return;
    }
    if (text === ',' || text === ';') {
      if (!frame.isStatement || frame.cases > 0) return;
      settle(index);
      if (frame.isPicking) frame.item += 1;
      return;
    }
    if (/^\$\d/u.test(text) || (/^\d/u.test(text) && text.length > 3)) {
      const position = text.startsWith('$') ? Number(text.slice(1)) : 0;
      frame.values.push({ from: index, position, to: index + text.length });
      return;
    }
    if (/^(?:e?'|\$)/iu.test(text) || (isMysql && text.startsWith('"'))) {
      // `data->>'password'` and `jsonb_build_object('password', $1)` name a field in a text.
      const isKey = /^(?:->|#>)/u.test(before ?? '') || (after === ',' && frame.isObject);
      const level = isKey ? levelOf(text.replace(/^e?'\{?|\}?'$/giu, '')) : 0;
      if (level > 0) frame.level = higher(frame.level, level);
      else frame.values.push({ from: index, position: 0, to: index + text.length });
      return;
    }
    if (!/^["`\p{L}_]/u.test(text)) return;
    if (word === 'case') frame.cases += 1;
    else if (word === 'end') frame.cases = Math.max(0, frame.cases - 1);
    else if (word === 'between') frame.isBetween = true;
    else if (word === 'and' && frame.isBetween) frame.isBetween = false;
    else if (word === 'and' || word === 'or') {
      if (frame.cases === 0) settle(index);
    } else if (frame.isStatement && frame.cases === 0 && STARTS.has(word) && before !== '.') {
      // A query may give back what stands in its `from`, as in `select v from (select $1 as v) q`.
      if (frame.clause === 'from' || frame.clause === 'join') {
        frame.picked = joined(frame.picked, frame.values);
        frame.values = [];
      }
      settle(index);
      frame.clause = word;
      if (word === 'from') frame.inherited = frame.level = 0;
      frame.isPicking = word === 'select';
      frame.item = 0;
    } else if (after !== '.') frame.level = higher(frame.level, levelOf(text));
  });
  settle(sql.length);
  while (stack.length > 0) {
    // The text was cut in the middle of brackets.
    const { level, values } = frame;
    frame = stack.pop() as Frame;
    frame.level = higher(frame.level, level);
    frame.values = joined(frame.values, values);
    settle(sql.length);
  }
  return found;
}

const NUMBER = /\$(\d+)/gu;
function secretPositions(
  sql: string,
  isCut: boolean,
): Pick<QueryDescription, 'codes' | 'columns' | 'ids' | 'secret' | 'unread'> {
  const values = secretValues(sql, false);
  const secret = new Set(values.secret.map(({ position }) => position));
  const ids = new Set(values.ids.map(({ position }) => position));
  const codes = new Set(values.codes.map(({ position }) => position));
  const columns = new Set<number>();
  const insert = insertedRows(sql, false);
  const levels = insert?.names.map(levelOf) ?? [];
  levels.forEach((level, index) => level >= ID && columns.add(index));
  if (levels.some((level) => level > 0)) {
    for (const row of insert?.rows ?? []) {
      row.forEach(([from, to], index) => {
        const level = levels[index] ?? 0;
        if (level === 0) return;
        for (const [, position] of sql.slice(from, to).matchAll(NUMBER))
          (level === SECRET ? secret : level === ID ? ids : codes).add(Number(position));
      });
    }
  }
  secret.delete(0);
  ids.delete(0);
  codes.delete(0);
  let unread = Infinity;
  if (isCut && secret.size + ids.size + codes.size + columns.size > 0) {
    unread = 0;
    for (const [, position] of sql.matchAll(NUMBER)) unread = Math.max(unread, Number(position));
  }
  return { codes, columns, ids, secret, unread };
}

/** MySQL marks values with `?` and names with backticks. The rest of this file reads `$1`. */
export function fromMysql(sql: string): string {
  let position = 0;
  return sql
    .slice(0, MAX_SQL)
    .replace(
      /'(?:[^'\\]|\\[\s\S]|'')*(?:'|$)|"(?:[^"\\]|\\[\s\S]|"")*(?:"|$)|`([^`]*)`|\?\??/gu,
      (match: string, name: string | undefined) => {
        if (name !== undefined) return `"${name}"`;
        if (match.startsWith('?')) return `$${(position += 1)}`;
        return match.startsWith('"') ? "''" : match;
      },
    );
}

export function describeQuery(sql: string): QueryDescription {
  const text = sql
    .slice(0, MAX_SQL)
    .replace(
      /'(?:[^']|'')*(?:'|$)|"(?:[^"]|"")*(?:"|$)|\/\*[\s\S]*?(?:\*\/|$)|--[^\n]*/gu,
      (match) => (/^['"]/u.test(match) ? match : ' '),
    )
    .trim();
  const first = /^\(*\s*([a-z]+)/iu.exec(text)?.[1]?.toLowerCase() ?? '';
  const hidden = secretPositions(text, sql.length >= MAX_SQL);
  const transaction = TRANSACTION[first];
  if (transaction !== undefined) return { ...hidden, title: transaction, write: false };

  // "with x as (...) update y" is an update, whatever the first word says.
  const verb =
    first === 'with'
      ? (/\b(insert|update|delete)\b(?!\s*$)/iu.exec(text)?.[1]?.toLowerCase() ?? 'select')
      : first;
  const known = VERBS[verb];
  const table = known?.[0].exec(text)?.[1];
  if (known === undefined || table === undefined) {
    const write = /^(?:alter|call|create|do|drop|grant|merge|revoke|truncate)$/u.test(verb);
    return {
      ...hidden,
      title: maskText(text.replace(/\s+/gu, ' ')).slice(0, 60) || 'Query',
      write,
    };
  }
  return {
    ...hidden,
    table,
    title: `${known[1]} ${table.replaceAll('_', ' ')}`,
    write: verb !== 'select',
  };
}

/** Hides the secret columns of rows that were passed as one value, such as `values ?`. */
function maskRows(value: unknown, columns: ReadonlySet<number>): string {
  let rows = value;
  if (typeof value === 'string') {
    try {
      rows = JSON.parse(value);
    } catch {
      return HIDDEN;
    }
  }
  if (!Array.isArray(rows)) return maskValue(value);
  const maskRow = (row: readonly unknown[]): unknown[] =>
    row.map((cell, index) => (columns.has(index) && cell !== null ? HIDDEN : cell));
  return maskValue(rows.every(Array.isArray) ? rows.map(maskRow) : maskRow(rows));
}

export const maskParams = (
  values: readonly unknown[],
  { codes, columns, ids, secret, unread }: Omit<QueryDescription, 'title' | 'write'>,
): string[] =>
  values.map((value, index) => {
    const position = index + 1;
    if (value !== null && (secret.has(position) || position > unread)) return HIDDEN;
    if (value !== null && ids.has(position) && hides(ID, value)) return HIDDEN;
    if (codes.has(position) && isLoginCode(value)) return HIDDEN;
    // Whole rows arrive as JSON. A plain value of such an insert has a place of its own.
    const isRows = columns.size > 0 && typeof value === 'string' && value.startsWith('[');
    return isRows ? maskRows(value, columns) : maskValue(value);
  });

/** Hides values written straight into the SQL. */
export function maskSql(source: string, isMysql = false): string {
  let sql = markColumns(source.slice(0, MAX_SQL), isMysql);
  const parts: [from: number, to: number][] = [];
  const insert = insertedRows(sql, isMysql);
  for (const row of insert?.rows ?? []) {
    row.forEach(([from, to], index) => {
      const written = sql.slice(from, to);
      const level = levelOf(insert?.names[index] ?? '');
      const isWritten = /['"\d]/u.test(written) && !/^\s*[$?]/u.test(written);
      if (isWritten && hides(level, written.replace(/['"\s]/gu, ''))) parts.push([from, to]);
    });
  }
  const { codes, ids, secret } = secretValues(sql, isMysql);
  for (const [level, values] of [
    [SECRET, secret],
    [ID, ids],
    [1, codes],
  ] as const)
    for (const { from, position, to } of values)
      if (position === 0 && hides(level, sql.slice(from, to).replace(/^'|'$/gu, '')))
        parts.push([from, to]);
  parts.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let masked = '';
  let end = 0;
  for (const [from, to] of parts) {
    // A value inside one that is hidden already.
    if (from < end) continue;
    masked += `${sql.slice(end, from)}'${HIDDEN}'`;
    end = to;
  }
  sql = masked + sql.slice(end);
  return unmarkColumns(maskText(sql)).slice(0, 20_000);
}
