// Loaded with `node --import @replayground/sdk/register`.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMainThread } from 'node:worker_threads';
import { connection, setConnection } from './api.js';
import type { Config } from './config.js';
import { customSteps, useAddon } from './custom.js';
import { holdFlows, holdSchedule, watchJobs, watchKeys, watchWorker } from './libraries/bullmq.js';
import { holdFetch, watchFetch, watchHttpClient, watchRequests } from './libraries/http.js';
import { watchLogs } from './libraries/logs.js';
import { watchMysql } from './libraries/mysql.js';
import { watchNodemailer } from './libraries/nodemailer.js';
import { watchPg } from './libraries/pg.js';
import { keepContext } from './libraries/pools.js';
import { INSIDE_POSTGRES, watchPostgres, watchPostgresClients } from './libraries/postgres.js';
import { watchIoredis, watchNodeRedis } from './libraries/redis.js';
import { watchModules } from './loader.js';
import { handleRows, handleUndo, isProduction, tell } from './notes.js';
import { NotReadyError, track, undo } from './undo.js';
import { readRows } from './rows.js';

async function loadConfig(): Promise<void> {
  const root = process.env['REPLAYGROUND_ROOT'] ?? process.cwd();
  const file = ['ts', 'mts', 'js', 'mjs']
    .map((type) => join(root, `replayground.config.${type}`))
    .find(existsSync);
  if (file === undefined) return;
  try {
    const { default: config } = (await import(pathToFileURL(file).href)) as {
      readonly default?: Config;
    };
    if (config === undefined) return;
    tell({ mask: config.mask ?? [], name: config.name, type: 'config' });
    for (const addon of config.addons ?? []) useAddon(addon);
  } catch (error) {
    console.warn(
      `Replayground could not read ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// Test runners often use threads. The runner of saved tests asks for capture by itself.
const isSavedTest = process.env['REPLAYGROUND_SAVED_TEST'] === '1';
if (process.env['REPLAYGROUND'] !== '1') {
  // `replayground` sets this. A preload that stays behind in a script or an image does nothing.
} else if (isProduction()) {
  console.warn('Replayground is for development only. It is off because NODE_ENV is "production".');
} else if ((isMainThread || isSavedTest) && connection() === undefined) {
  setConnection(customSteps);
  watchModules(
    [
      {
        file: /\/postgres\/(?:cjs\/)?src\/query\.js$/u,
        library: 'postgres',
        name: 'Query',
        watch: watchPostgres,
      },
      {
        file: /\/postgres\/(?:cjs\/)?src\/index\.js$/u,
        inside: INSIDE_POSTGRES,
        library: 'postgres',
        name: 'default',
        watch: watchPostgresClients,
      },
      { file: /\/pg\/lib\/client\.js$/u, library: 'pg', name: 'Client', watch: watchPg },
      {
        file: /\/bullmq\/dist\/(?:esm|cjs)\/classes\/job\.js$/u,
        library: 'bullmq',
        name: 'Job',
        watch: watchJobs,
      },
      {
        file: /\/bullmq\/dist\/(?:esm|cjs)\/classes\/worker\.js$/u,
        library: 'bullmq',
        name: 'Worker',
        watch: watchWorker,
      },
      {
        file: /\/bullmq\/dist\/(?:esm|cjs)\/classes\/queue-keys\.js$/u,
        library: 'bullmq',
        name: 'QueueKeys',
        watch: watchKeys,
      },
      {
        file: /\/bullmq\/dist\/(?:esm|cjs)\/classes\/flow-producer\.js$/u,
        library: 'bullmq',
        name: 'FlowProducer',
        watch: holdFlows,
      },
      {
        file: /\/bullmq\/dist\/(?:esm|cjs)\/classes\/job-scheduler\.js$/u,
        library: 'bullmq',
        name: 'JobScheduler',
        watch: ({ prototype }: { prototype: object }) =>
          holdSchedule(prototype, 'upsertJobScheduler', 2),
      },
      {
        file: /\/bullmq\/dist\/(?:esm|cjs)\/classes\/repeat\.js$/u,
        library: 'bullmq',
        name: 'Repeat',
        watch: ({ prototype }: { prototype: object }) => {
          holdSchedule(prototype, 'updateRepeatableJob', 0);
          // Its name in older versions.
          holdSchedule(prototype, 'addNextRepeatableJob', 0);
        },
      },
      {
        file: /\/pg-pool\/index\.js$/u,
        library: 'pg',
        name: 'Pool',
        watch: ({ prototype }: { prototype: object }) => keepContext(prototype, 'connect'),
      },
      {
        file: /\/mysql2\/lib\/(?:base\/)?connection\.js$/u,
        library: 'mysql2',
        name: 'Connection',
        watch: watchMysql,
      },
      {
        file: /\/mysql2\/lib\/(?:base\/)?pool\.js$/u,
        library: 'mysql2',
        name: 'Pool',
        watch: ({ prototype }: { prototype: object }) => keepContext(prototype, 'getConnection'),
      },
      {
        file: /\/ioredis\/built\/(?:Redis|cluster\/index)\.js$/u,
        library: 'ioredis',
        name: 'Redis',
        watch: watchIoredis,
      },
      {
        file: /\/@redis\/client\/dist\/lib\/client\/index\.js$/u,
        library: 'redis',
        name: 'RedisClient',
        watch: watchNodeRedis,
      },
      {
        file: /\/nodemailer\/(?:dist\/(?:esm|cjs)|lib)\/mailer\/index\.js$/u,
        library: 'nodemailer',
        name: 'Mail',
        watch: watchNodemailer,
      },
    ],
    (name) => tell({ name, type: 'library' }),
  );
  watchRequests();
  watchFetch();
  watchHttpClient();
  holdFetch();
  watchLogs();
  handleRows(
    (requestId, reads) =>
      void readRows(reads).then((found) => tell({ ...found, requestId, type: 'rows' })),
  );
  handleUndo(
    (key) => void track(key).finally(() => tell({ key, type: 'tracked' })),
    (commandId, what) =>
      void undo(what).then(
        () => tell({ result: { commandId, ok: true }, type: 'replayed' }),
        (error: unknown) =>
          tell({
            result: {
              commandId,
              message: error instanceof Error ? error.message : String(error),
              ok: false,
              ...(error instanceof NotReadyError ? { isElsewhere: true } : {}),
            },
            type: 'replayed',
          }),
      ),
  );
  if (!isSavedTest) await loadConfig();
}
