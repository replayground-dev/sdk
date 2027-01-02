import { canAsk, type Row } from '../rows.js';
import { canChange, databaseKey, getReady, isTracking } from '../undo.js';
import { begin, current, fail, isRecording, succeed, type Note } from '../notes.js';

type Handler = (query: unknown) => unknown;
interface Query {
  readonly executed: boolean;
  readonly strings: readonly string[];
  readonly args: readonly unknown[];
  readonly handler: Handler;
  readonly canceller: unknown;
  /** The final SQL and values, set by the driver when it sends the query. */
  readonly string?: string;
  readonly parameters?: readonly unknown[];
  /** The same in version 4, which also has getters that build it. Those would change the query. */
  readonly built?: { readonly text: string; readonly values: readonly unknown[] } | null;
  /** The queries of a batch, which are settled one by one. */
  readonly parts?: readonly Query[];
  /** Both are set by `cursor`. */
  readonly cursorRows?: number;
  cursorFn?: ((rows: readonly unknown[]) => unknown) | undefined;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  handle(): Promise<unknown>;
}

const plain = (value: unknown): unknown => {
  const inner =
    typeof value === 'object' && value !== null && 'value' in value && 'type' in value
      ? value.value
      : value;
  if (typeof inner === 'string') return inner.length > 2000 ? inner.slice(0, 2000) : inner;
  if (typeof inner !== 'object' || inner === null)
    return typeof inner === 'function' ? '[function]' : inner;
  if (inner instanceof Date) return inner;
  if (inner instanceof Uint8Array) return `${inner.byteLength} bytes`;
  try {
    return (JSON.stringify(inner) ?? '').slice(0, 2000);
  } catch {
    return '[object]';
  }
};
export const plainValues = (values: readonly unknown[]): unknown[] =>
  values.slice(0, 100).map(plain);

const withPositions = (strings: readonly string[]): string =>
  strings.length === 1
    ? (strings[0] ?? '')
    : strings.reduce((sql, part, index) => `${sql}$${index}${part}`);

const pack = (query: Query, rows: number | undefined): unknown[] => [
  query.built?.text ??
    (isVersion4(query) ? undefined : query.string) ??
    withPositions(query.strings),
  plainValues(
    query.built?.values ?? (isVersion4(query) ? undefined : query.parameters) ?? query.args,
  ),
  rows ?? 0,
];
/** Version 3 gives each query its own `resolve`. Version 4 has one on the class. */
const isVersion4 = (query: Query): boolean => 'built' in query;
const countOf = (value: unknown): number =>
  (value as { readonly count?: number } | undefined)?.count ?? 0;

type Again = new (
  strings: readonly string[],
  args: readonly unknown[],
  handler: Handler,
  ...rest: unknown[]
) => Promise<readonly Row[]>;

type Asked = Promise<readonly Row[]>;
type Make = (sql: string, params: readonly unknown[], how?: Handler, options?: object) => Asked;
interface Connection {
  reserved: (() => void) | null;
  execute(query: unknown): unknown;
}

/** Version 4 sends these together, and Postgres treats them as one transaction. */
const askTogether =
  (make: Make): ((sql: string, params: readonly unknown[]) => Asked) =>
  async (sql, params) => {
    const parts = [
      make("select set_config('transaction_read_only', 'on', true)", []),
      make(sql, params),
    ];
    const both = make('', []) as Asked & { strings: unknown; parts: unknown };
    both.strings = [];
    both.parts = parts;
    for (const part of parts) (part as Asked & { executed: boolean }).executed = true;
    const [, rows] = (await both) as unknown as readonly (readonly Row[])[];
    return rows ?? [];
  };

/** Version 3 lends out a connection in the same way for its own `sql.begin`. */
const askInTransaction =
  (make: Make): ((sql: string, params: readonly unknown[]) => Asked) =>
  async (sql, params) => {
    let connection: Connection | undefined;
    await make('begin read only', [], undefined, {
      onexecute(lent: Connection) {
        connection = lent;
        // As long as this is set, the pool gives the connection to nobody else.
        lent.reserved = () => undefined;
      },
    });
    const lent = connection;
    if (lent === undefined) return [];
    const here = ((query: unknown) => void lent.execute(query)) as unknown as Handler;
    try {
      return await make(sql, params, here);
    } finally {
      // The driver takes the connection back when the transaction is over.
      await make('rollback', [], here);
    }
  };

interface Client {
  begin(mode: string, work: (sql: Client) => unknown): Promise<readonly Row[]>;
  unsafe(sql: string, params: readonly unknown[], options: object): Asked;
  end(): Promise<void>;
}
type Options = Readonly<Record<string, unknown>>;
interface Clients {
  readonly create: (address: unknown, options?: Options) => Client;
  readonly onClient: (
    see: (
      address: unknown,
      options: Options | undefined,
      full: Readonly<Record<'host' | 'port' | 'database', unknown>>,
    ) => void,
  ) => void;
}
/** Runs at the end of the driver's own file, because nothing there tells about a new client. */
export const INSIDE_POSTGRES = `{
  create: Postgres,
  onClient(see) {
    const own = parseOptions;
    parseOptions = (a, b) => {
      const options = own(a, b);
      see(a, b, options);
      return options;
    };
  },
}`;

/** The app's only database, and `several` when a connection could belong to more than one. */
let known: { readonly key: string; readonly ask: Parameters<typeof canAsk>[0] } | undefined;
let isSeveral = false;
/** Says that work used the only database this driver knows. */
let usedPostgres: (() => void) | undefined;
export function watchPostgresClients({ create, onClient }: Clients): void {
  onClient((address, options, { host, port, database }) => {
    const isText = !address || typeof address === 'string';
    const own = (isText ? options : address) as Options | undefined;
    // The driver passes its own finished options when it makes a client for itself.
    if (own?.['shared'] !== undefined) return;
    const key = JSON.stringify([host, port, database]);
    if (known !== undefined && known.key !== key) isSeveral = true;
    const ask = async (sql: string, params: readonly unknown[]): Promise<readonly Row[]> => {
      const { timeout: _, ...rest } = own ?? {};
      const mine = { ...rest, idle_timeout: 5, max: 1, onclose: undefined, onnotice: () => {} };
      const client = isText ? create(address, mine) : create(mine);
      try {
        return await client.begin('read only', (transaction) =>
          transaction.unsafe(sql, params, { prepare: false, simple: false }),
        );
      } finally {
        await client.end();
      }
    };
    known = { ask, key };
    const change = (isWork: boolean): void =>
      canChange(
        databaseKey(host, port, database),
        async (mode, work) => {
          const { timeout: _, ...rest } = own ?? {};
          const mine = { ...rest, idle_timeout: 5, max: 1, onclose: undefined, onnotice: () => {} };
          const client = isText ? create(address, mine) : create(mine);
          try {
            let answer: unknown;
            await client.begin(mode, async (transaction) => {
              answer = await work((sql, params) =>
                transaction.unsafe(sql, params, { prepare: false, simple: false }),
              );
            });
            return answer as Awaited<ReturnType<typeof work>>;
          } finally {
            await client.end();
          }
        },
        isWork,
      );
    change(false);
    usedPostgres = isSeveral ? undefined : () => change(true);
  });
}

/** For each batch of rows, a cursor in a loop gets new functions. So this watches their place. */
function countRows(query: Query): () => number {
  let { cursorFn } = query;
  let count = 0;
  Object.defineProperty(query, 'cursorFn', {
    configurable: true,
    get: () =>
      cursorFn
        ? (rows: readonly unknown[]) => {
            count += rows.length;
            return cursorFn?.(rows);
          }
        : cursorFn,
    set: (next: typeof cursorFn) => void (cursorFn = next),
  });
  return () => count;
}
function watchCursor(query: Query, note: Note<Query, number>): void {
  let { reject, resolve } = query;
  const count = countRows(query);
  Object.defineProperties(query, {
    reject: {
      configurable: true,
      get: () => (error: unknown) => {
        fail(note, error);
        reject(error);
      },
      set: (next: typeof reject) => void (reject = next),
    },
    resolve: {
      configurable: true,
      get: () => (value: unknown) => {
        succeed(note, count());
        resolve(value);
      },
      set: (next: typeof resolve) => void (resolve = next),
    },
  });
}

export function watchPostgres(library: { readonly prototype: Query }): void {
  const { prototype } = library;
  const { handle } = prototype;
  const Again = library as unknown as Again;
  const notes = new WeakMap<Query, Note<Query, number>>();
  /** Version 4 answers a cursor with its last batch only. */
  const counts = new WeakMap<Query, () => number>();
  /** Queries that already waited for the rows to be read. */
  const waited = new WeakSet<Query>();
  const isShared = Object.hasOwn(prototype, 'resolve');
  if (isShared) {
    const { reject, resolve } = prototype;
    prototype.resolve = function replaygroundResolve(value) {
      const note = notes.get(this);
      if (note !== undefined) succeed(note, counts.get(this)?.() ?? countOf(value));
      resolve.call(this, value);
    };
    prototype.reject = function replaygroundReject(error) {
      const note = notes.get(this);
      if (note !== undefined) fail(note, error);
      reject.call(this, error);
    };
  }
  const watch = (query: Query): void => {
    const note = begin('query', query, pack);
    if (isShared) {
      if (query.cursorFn) counts.set(query, countRows(query));
      return void notes.set(query, note);
    }
    if (query.cursorRows !== undefined) return watchCursor(query, note);
    const { resolve, reject } = query;
    query.resolve = function watched(this: unknown, value) {
      succeed(note, countOf(value));
      resolve.call(this as Query, value);
    };
    query.reject = function watched(this: unknown, error) {
      fail(note, error);
      reject.call(this as Query, error);
    };
  };

  /** The driver's own pool, once a job or request has used it. */
  let pool: Handler | undefined;
  let isKnown = false;
  const learn = (query: Query, isWork: boolean): void => {
    try {
      if (isWork) usedPostgres?.();
      meet(query, isWork);
    } catch {
      // Another version of the driver. Its queries are still shown, and the app must not notice.
      isKnown = true;
    }
  };
  const meet = ({ canceller, handler }: Query, isWork: boolean): void => {
    // Inside a transaction the driver uses another handler, which only that work may use.
    if (handler.name === 'handler' && /CONNECTION_ENDED|pool\.query\(/u.test(String(handler))) {
      if (isWork) pool = handler;
      isKnown = true;
      const make: Make = (sql, params, how = handler, options = {}) =>
        isShared
          ? new Again([sql], params, how, { prepare: false, ...options })
          : new Again([sql], params, how, canceller, { prepare: false, ...options });
      canAsk(isShared ? askTogether(make) : askInTransaction(make), isWork);
    } else if (!isKnown && known !== undefined && !isSeveral) {
      // An app may only use connections that it reserves, which other work cannot share.
      isKnown = true;
      canAsk(known.ask, isWork);
    }
  };
  prototype.handle = function replaygroundHandle(): Promise<unknown> {
    if (!this.executed && isTracking() && current() !== undefined) {
      const ready = getReady();
      if (ready !== undefined && !waited.has(this)) {
        waited.add(this);
        return ready.then(() => this.handle());
      }
    }
    // A worker that has just started can answer before its first job.
    if (!isKnown && !this.executed) learn(this, false);
    // Queries outside a request or job are pool upkeep and boot checks.
    if (isRecording() && !this.executed && current() !== undefined) {
      if (pool !== this.handler) learn(this, true);
      (this.parts ?? [this]).forEach(watch);
    }
    return handle.call(this);
  };
}
