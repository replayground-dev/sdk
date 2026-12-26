import type { Addon } from './api.js';

export interface Config {
  /** Shown in the window. Defaults to the name of the folder. */
  readonly name?: string;
  /** Field names to hide in addition to the built-in list. */
  readonly mask?: readonly string[];
  // Each add-on has its own data type, which this list does not need to know.
  // oxlint-disable-next-line typescript/no-explicit-any
  readonly addons?: readonly Addon<any, any>[];
  /**
   * What runs each queue's jobs. Saved tests call it. Import inside the function, so your code
   * loads after `test.env` is set.
   *
   * @example { email: async (job) => (await import('./src/jobs/email.js')).sendEmail(job) }
   */
  readonly handlers?: Readonly<Record<string, Handler>>;
  readonly test?: TestSettings;
}

/** The parts of a BullMQ job that a handler usually reads. */
export interface SavedJob {
  readonly id: string;
  readonly name: string;
  // Each queue has its own data, which only its handler knows.
  // oxlint-disable-next-line typescript/no-explicit-any
  readonly data: any;
  readonly queueName: string;
  readonly attemptsMade: number;
  readonly timestamp: number;
  readonly opts: { readonly attempts: number };
  readonly log: (line: string) => Promise<number>;
  readonly updateProgress: (progress: unknown) => Promise<void>;
  readonly updateData: (data: unknown) => Promise<void>;
}
/** The second argument is what `test.setup` returned. */
// oxlint-disable-next-line typescript/no-explicit-any
export type Handler = (job: any, app: any) => unknown;

export interface TestSettings {
  /** A Postgres address. Saved tests empty the tables they use, so its name must contain "test". */
  readonly database?: string;
  /**
   * Starts your app, once for each test file. Its result is the second argument of every handler.
   * What happens in here does not count as work of a job.
   *
   * @example async () => NestFactory.createApplicationContext((await import('./src/app.module.js')).AppModule)
   */
  readonly setup?: () => unknown;
  /** Set before your code loads, such as the variable that holds your database address. */
  readonly env?: Readonly<Record<string, string>>;
}
const places = new WeakMap<Config, string | undefined>();
/** The stack of the call to `defineConfig`. Saved tests look for the database driver from there. */
export const definedAt = (config: Config): string | undefined => places.get(config);
export function defineConfig(config: Config): Config {
  places.set(config, new Error('Where the config is').stack);
  return config;
}
