import { canAsk, type Row } from '../rows.js';
import { canChange, databaseKey, getReady, isTracking } from '../undo.js';
import { begin, current, fail, isRecording, succeed, type Note } from '../notes.js';
import { plainValues } from './postgres.js';

type Callback = (error: unknown, result: unknown) => void;
interface Source {
  readonly text: string;
  readonly values: readonly unknown[];
}
type PromiseLike = new (
  executor: (resolve: (value: unknown) => void, reject: (error: unknown) => void) => void,
) => Promise<unknown>;
interface Client {
  readonly connectionParameters?: object;
  readonly password?: unknown;
  connect(...args: unknown[]): Promise<void>;
  end(): Promise<void>;
  _Promise: PromiseLike;
  query(config: unknown, values?: unknown, callback?: unknown): unknown;
}

const pack = ({ text, values }: Source, rows: number | undefined): unknown[] => [
  text,
  plainValues(values),
  rows ?? 0,
];
const rowsOf = (result: unknown): number => {
  const last = (Array.isArray(result) ? result.at(-1) : result) as
    | { readonly rowCount?: number | null }
    | undefined;
  return last?.rowCount ?? 0;
};

/** `new Query()`, `pg-cursor` and `pg-query-stream`. The client reports to them by these names. */
interface Submitted {
  readonly text?: unknown;
  readonly values?: unknown;
  readonly cursor?: Submitted;
  handleCommandComplete?(...args: unknown[]): unknown;
  handleDataRow?(...args: unknown[]): unknown;
  handleError?(error: unknown, ...rest: unknown[]): unknown;
  handleReadyForQuery?(...args: unknown[]): unknown;
}
function watchSubmitted(query: Submitted): void {
  const { text, values } = typeof query.text === 'string' ? query : (query.cursor ?? query);
  const { handleCommandComplete, handleDataRow, handleError, handleReadyForQuery } = query;
  if (
    typeof text !== 'string' ||
    handleDataRow === undefined ||
    handleError === undefined ||
    handleReadyForQuery === undefined
  )
    return;
  const source = { text, values: Array.isArray(values) ? (values as unknown[]) : [] };
  const note: Note<Source, number> = begin('query', source, pack);
  let rows = 0;
  query.handleDataRow = function watched(...args) {
    rows += 1;
    return handleDataRow.apply(this, args);
  };
  if (handleCommandComplete !== undefined)
    query.handleCommandComplete = function watched(...args) {
      // A write without `returning` gives no rows, only a text such as `INSERT 0 2`.
      const tag = (args[0] as { readonly text?: unknown } | undefined)?.text;
      if (rows === 0) rows = Number(/ (\d+)$/u.exec(String(tag))?.[1] ?? 0);
      return handleCommandComplete.apply(this, args);
    };
  query.handleError = function watched(...args) {
    fail(note, args[0]);
    return handleError.apply(this, args);
  };
  query.handleReadyForQuery = function watched(...args) {
    succeed(note, rows);
    return handleReadyForQuery.apply(this, args);
  };
}

export function watchPg(library: { readonly prototype: Client }): void {
  const { connect, query } = library.prototype;
  const Another = library as unknown as new (options: object) => Client;
  let asked: object | undefined;
  const learn = ({ connectionParameters, password }: Client, isWork: boolean): void => {
    // A connection of its own, so a failed question cannot spoil the app's transaction. It is
    // opened when a question comes, and closed after it.
    canAsk(async (sql, params) => {
      const client = new Another({ ...connectionParameters, password });
      await connect.call(client);
      try {
        await query.call(client, 'begin read only');
        // With a name, the driver sends it in the form that allows only one statement.
        const question = { name: 'replayground', text: sql, values: params };
        return ((await query.call(client, question)) as { readonly rows: Row[] }).rows;
      } finally {
        await client.end();
      }
    }, isWork);
    const { database, host, port } = (connectionParameters ?? {}) as Record<string, unknown>;
    canChange(
      databaseKey(host, port, database),
      async (mode, work) => {
        const client = new Another({ ...connectionParameters, password });
        await connect.call(client);
        try {
          await query.call(client, `begin ${mode}`);
          const answer = await work(
            async (sql, params) =>
              ((await query.call(client, sql, params)) as { readonly rows: Row[] }).rows,
          );
          await query.call(client, 'commit');
          return answer;
        } finally {
          // Without a commit, the server takes everything back.
          await client.end();
        }
      },
      isWork,
    );
  };
  // A worker that has just started can answer before its first job.
  let isKnown = false;
  library.prototype.connect = function replaygroundConnect(...args) {
    if (!isKnown && this.connectionParameters !== undefined) {
      isKnown = true;
      learn(this, false);
    }
    if (!isTracking()) return connect.apply(this, args);
    // A replay whose rows have not been read yet. The app gets its connection after that.
    const [callback] = args;
    if (typeof callback === 'function')
      return connect.call(this, (...answer: unknown[]) => {
        void Promise.resolve(getReady()).then(() => {
          (callback as (...values: unknown[]) => void)(...answer);
        });
      });
    return connect.apply(this, args).then(async (answer) => {
      await getReady();
      return answer;
    });
  };
  library.prototype.query = function replaygroundQuery(config, values, callback) {
    const options = config as
      | {
          readonly text?: unknown;
          readonly values?: unknown;
          readonly submit?: unknown;
          readonly callback?: unknown;
        }
      | null
      | undefined;
    const text = typeof config === 'string' ? config : options?.text;
    if (!isRecording() || current() === undefined)
      return query.call(this, config, values, callback);
    if (typeof options?.submit === 'function') watchSubmitted(options as Submitted);
    if (typeof text !== 'string' || typeof options?.submit === 'function') {
      return query.call(this, config, values, callback);
    }

    if (this.connectionParameters !== undefined && asked !== this.connectionParameters) {
      asked = this.connectionParameters;
      learn(this, true);
    }
    const given = Array.isArray(values)
      ? values
      : Array.isArray(options?.values)
        ? options.values
        : [];
    const note = begin('query', { text, values: given as readonly unknown[] }, pack);
    const watch = (original: Callback): Callback =>
      function watched(this: unknown, error, result) {
        if (error) fail(note, error);
        else succeed(note, rowsOf(result));
        return original.call(this, error, result);
      };

    if (typeof values === 'function') return query.call(this, config, watch(values as Callback));
    if (typeof callback === 'function')
      return query.call(this, config, values, watch(callback as Callback));
    if (typeof options?.callback === 'function') {
      return query.call(
        this,
        { ...options, callback: watch(options.callback as Callback) },
        values,
      );
    }

    // The driver builds its promise with this constructor. Listening inside it, instead of on
    // the promise it returns, keeps unhandled rejections and the order of callbacks the same.
    const { _Promise: Original } = this;
    this._Promise = function Watched(executor: ConstructorParameters<PromiseLike>[0]) {
      return new Original((resolve, reject) =>
        executor(
          (value) => {
            succeed(note, rowsOf(value));
            resolve(value);
          },
          (error) => {
            fail(note, error);
            reject(error);
          },
        ),
      );
    } as unknown as PromiseLike;
    try {
      return query.call(this, config, values, callback);
    } catch (error) {
      fail(note, error);
      throw error;
    } finally {
      this._Promise = Original;
    }
  };
}
