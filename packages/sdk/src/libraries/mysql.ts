import { errorMonitor } from 'node:events';
import { begin, current, fail, isRecording, succeed, type Note } from '../notes.js';
import { plainValues } from './postgres.js';

type Callback = (this: unknown, ...answer: unknown[]) => unknown;
/** What the driver keeps for a query that is waiting or running. */
interface Command {
  sql?: unknown;
  values?: unknown;
  onResult?: unknown;
  on(event: string | symbol, listener: (value?: unknown) => void): unknown;
}
interface Connection {
  query(...args: unknown[]): Command;
  execute(...args: unknown[]): Command;
}
interface Source {
  readonly sql: string;
  readonly values: unknown;
}

const pack = ({ sql, values }: Source, rows: number | undefined): unknown[] => [
  sql,
  // Named placeholders come as one object, which is masked by its field names.
  values === undefined || values === null
    ? []
    : plainValues(Array.isArray(values) ? values : [values]),
  rows ?? 0,
  'mysql',
];
const isHeader = (value: unknown): value is { readonly affectedRows: number } =>
  typeof value === 'object' && value !== null && 'affectedRows' in value;
function rowsOf(result: unknown, fields: unknown): number {
  if (isHeader(result)) return result.affectedRows;
  if (!Array.isArray(result)) return 0;
  // A procedure or several statements answer with one list of columns for each.
  const isSeveral =
    Array.isArray(fields) && fields.some((each) => each === undefined || Array.isArray(each));
  return isSeveral ? rowsOf(result.at(-1), undefined) : result.length;
}

/** Both methods take `(sql, values?, callback?)`, with an object or a ready command as `sql`. */
function watchMethod(prototype: Connection, method: 'query' | 'execute'): void {
  const original = prototype[method];
  prototype[method] = function replaygroundQuery(...args) {
    if (!isRecording() || current() === undefined) return original.apply(this, args);
    const [first, second] = args;
    const options = (typeof first === 'object' && first !== null ? first : undefined) as
      | Command
      | undefined;
    const sql = options === undefined ? first : options.sql;
    if (typeof sql !== 'string') return original.apply(this, args);
    const given = typeof second === 'function' ? undefined : second;
    // The driver writes the values into the SQL of a command, so both are read before that.
    const note: Note<Source, number> = begin(
      'query',
      { sql, values: given ?? options?.values },
      pack,
    );
    const watch = (callback: Callback): Callback =>
      function watched(...answer) {
        const [error, rows, fields] = answer;
        if (error) fail(note, error);
        else succeed(note, rowsOf(rows, fields));
        return callback.apply(this, answer);
      };
    const place = args.findIndex((value) => typeof value === 'function');
    let isWatched = place !== -1;
    if (isWatched) args[place] = watch(args[place] as Callback);
    else if (typeof options?.onResult === 'function') {
      // A pool makes the command itself and sends it once it has a connection.
      options.onResult = watch(options.onResult as Callback);
      isWatched = true;
    }
    try {
      const command = original.apply(this, args);
      if (!isWatched) {
        let rows = 0;
        command.on('result', (row) => {
          rows += isHeader(row) ? row.affectedRows : 1;
        });
        // Does not count as a listener, so an error that the app ignores still stops it.
        command.on(errorMonitor, (error) => fail(note, error));
        command.on('end', () => succeed(note, rows));
      }
      return command;
    } catch (error) {
      fail(note, error);
      throw error;
    }
  };
}

export function watchMysql(library: { readonly prototype: Connection }): void {
  // Newer versions keep these on a parent class, whose file is watched too.
  if (!Object.hasOwn(library.prototype, 'query')) return;
  watchMethod(library.prototype, 'query');
  watchMethod(library.prototype, 'execute');
}
