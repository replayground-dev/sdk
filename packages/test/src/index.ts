import { deepStrictEqual } from 'node:assert/strict';
import type { HeldResponse, SavedRows, StepEvent } from '@replayground/protocol';
import type { Config, SavedJob } from '@replayground/sdk';
import { collect, install, runApart } from './collect.js';
import { openDatabase } from './database.js';
import { checkContent, type ExpectedEmail } from './email.js';
import { endWithTests } from './finish.js';
import { callerOf, importsOf } from './places.js';

export type { ExpectedEmail } from './email.js';

export interface Expected {
  /** Such as "Added to invites, 1 row". */
  readonly writes: readonly string[];
  readonly emails: readonly ExpectedEmail[];
  /** Names of the jobs that the handler queued. */
  readonly queued: readonly string[];
  /** Calls to other services, such as "POST api.stripe.com/v1/charges". */
  readonly calls: readonly string[];
}
export interface SavedRun {
  readonly queue: string;
  readonly job: { readonly name: string; readonly data: unknown };
  /** What the database held before the job ran. Parents come first. */
  readonly rows?: SavedRows;
  /** Recorded answers of other services. Nothing real is called. */
  readonly answers?: readonly HeldResponse[];
  /** Only the kinds given here are compared. An empty list means that none may happen. */
  readonly expect: Partial<Expected>;
}

const hostAndPath = (address: string | undefined): string => {
  try {
    const { host, pathname } = new URL(address ?? '');
    return `${host}${pathname}`;
  } catch {
    return address ?? '';
  }
};

const inOrder = (steps: readonly StepEvent[]): readonly StepEvent[] =>
  steps.filter(({ status }) => status === 'ok').toSorted((a, b) => a.startedAt - b.startedAt);

/** What a job did to the world. Ids, dates and tokens differ on every run, so they are left out. */
export function whatHappened(steps: readonly StepEvent[]): Expected {
  const done = inOrder(steps);
  return {
    calls: done
      .filter(({ kind }) => kind === 'fetch')
      .map(({ method, url }) => `${method} ${hostAndPath(url)}`),
    emails: done
      .filter(({ kind }) => kind === 'email')
      .map(({ email }) => ({ subject: email?.subject ?? '', to: email?.to ?? '' })),
    queued: done.filter(({ kind }) => kind === 'enqueue').map(({ title }) => title),
    writes: done
      .filter(({ kind, table, write }) => kind === 'query' && write === true && table !== undefined)
      .map(({ rows, title }) => `${title}, ${rows ?? 0} ${rows === 1 ? 'row' : 'rows'}`),
  };
}

let runs = 0;
/** Each app starts once, and all tests of the file share it. */
const apps = new WeakMap<Config, Promise<unknown>>();

/**
 * Runs the job again with your current code. Fails if the handler throws, or if the writes,
 * emails, queued jobs or outside calls listed in `expect` differ from the good run.
 */
export async function replay(config: Config, saved: SavedRun): Promise<void> {
  const { stack = '' } = new Error('Where the test is');
  endWithTests(stack);
  const handler = config.handlers?.[saved.queue];
  if (handler === undefined)
    throw new Error(
      `Add a handler for the "${saved.queue}" queue to replayground.config, so this test can run its jobs.`,
    );
  for (const [name, value] of Object.entries(config.test?.env ?? {})) process.env[name] = value;
  // The rows are filled with the app's own driver, which has to be watched before it loads.
  const { definedAt } = await install();
  const { setup } = config.test ?? {};
  if (setup !== undefined && !apps.has(config)) apps.set(config, runApart(setup));
  const app = await apps.get(config);
  if (saved.rows !== undefined && Object.keys(saved.rows).length > 0) {
    const address = config.test?.database;
    if (address === undefined)
      throw new Error(
        'This test needs rows in a database. Set test.database in replayground.config.',
      );
    const own = callerOf(stack);
    const given = callerOf(definedAt(config));
    const from = given ?? own ?? process.cwd();
    const places = [...importsOf(handler, from), ...importsOf(setup, from), given, own];
    const database = await openDatabase(address, [
      ...places.filter((place) => place !== undefined),
      process.cwd(),
    ]);
    try {
      await database.fill(saved.rows);
    } finally {
      await database.close();
    }
  }

  const id = `saved-${(runs += 1)}`;
  const job: SavedJob = {
    attemptsMade: 0,
    data: structuredClone(saved.job.data),
    id,
    log: async () => 0,
    name: saved.job.name,
    opts: { attempts: 1 },
    queueName: saved.queue,
    timestamp: Date.now(),
    updateData: async () => undefined,
    updateProgress: async () => undefined,
  };
  const steps = await collect(
    { data: job.data, id, name: job.name, queue: saved.queue },
    saved.answers ?? [],
    () => handler(job, app),
  );
  const isGiven = ([, value]: [string, unknown]): boolean => value !== undefined;
  const expected: Record<string, unknown> = Object.fromEntries(
    Object.entries(saved.expect).filter(isGiven),
  );
  const happened = Object.entries(whatHappened(steps)).filter(([kind]) => kind in expected);
  const { emails } = saved.expect;
  if (emails !== undefined) expected['emails'] = emails.map(({ subject, to }) => ({ subject, to }));
  deepStrictEqual(Object.fromEntries(happened), expected);
  if (emails !== undefined)
    checkContent(
      emails,
      inOrder(steps)
        .filter(({ kind }) => kind === 'email')
        .map(({ email }) => email),
    );
}
