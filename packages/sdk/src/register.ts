// Loaded with `node --import @replayground/sdk/register`.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMainThread } from 'node:worker_threads';
import { connection, setConnection } from './api.js';
import type { Config } from './config.js';
import { customSteps, useAddon } from './custom.js';
import {
  watchFlows,
  watchSchedule,
  watchJobs,
  watchKeys,
  watchWorker,
} from './libraries/bullmq.js';
import { holdFetch, watchFetch, watchHttpClient, watchRequests } from './libraries/http.js';
import { watchLogs } from './libraries/logs.js';
import { watchMysql } from './libraries/mysql.js';
import { watchNodemailer } from './libraries/nodemailer.js';
import { watchPg } from './libraries/pg.js';
import { keepContext } from './libraries/pools.js';
import { INSIDE_POSTGRES, watchPostgres, watchPostgresClients } from './libraries/postgres.js';
import { watchIoredis, watchNodeRedis } from './libraries/redis.js';
import { watchModules } from './loader.js';
import {
  handleRows,
  handleUndo,
  isProduction,
  recordCrash,
  sendLastNotes,
  tell,
  turnOff,
  watchRejections,
} from './notes.js';
import { NotReadyError, track, undo } from './undo.js';
import { readRows } from './rows.js';

/** Before these, an app that also uses a loader such as tsx would stop, because of a bug in Node. */
function isSupported(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > 25 || (major === 25 && minor >= 3) || (major === 24 && minor >= 12);
}

async function loadConfig(): Promise<void> {
  // In a workspace, the file next to the app wins over the one at the root.
  const file = [process.cwd(), process.env['REPLAYGROUND_ROOT'] ?? '.']
    .flatMap((folder) =>
      ['ts', 'mts', 'js', 'mjs'].map((type) => join(folder, `replayground.config.${type}`)),
    )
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
    // The file may name fields to mask. Without them, nothing may leave the app.
    turnOff();
    const { code, message } = error as { readonly code?: unknown; readonly message?: unknown };
    const isMissing = code === 'ERR_MODULE_NOT_FOUND' && String(message).includes('@replayground/');
    console.warn(
      `Replayground is off, because it could not read ${file}: ${String(message ?? error)}${
        isMissing ? '\nInstall it in your project: npm install --save-dev @replayground/sdk' : ''
      }`,
    );
  }
}

// Test runners often use threads. The runner of saved tests asks for capture by itself.
const isSavedTest = process.env['REPLAYGROUND_SAVED_TEST'] === '1';
if (process.env['REPLAYGROUND'] !== '1') {
  // `replayground` sets this. A preload that stays behind in a script or an image does nothing.
} else if (isProduction()) {
  console.warn('Replayground is for development only. It is off because NODE_ENV is "production".');
} else if (!isSupported(process.versions.node)) {
  if (isMainThread)
    console.warn(
      `Replayground is off, because it needs Node 24.12 or newer and this is ${process.versions.node}. Your app runs as usual.`,
    );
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
        watch: watchFlows,
      },
      {
        file: /\/bullmq\/dist\/(?:esm|cjs)\/classes\/job-scheduler\.js$/u,
        library: 'bullmq',
        name: 'JobScheduler',
        watch: ({ prototype }: { prototype: object }) =>
          watchSchedule(prototype, 'upsertJobScheduler', 2),
      },
      {
        file: /\/bullmq\/dist\/(?:esm|cjs)\/classes\/repeat\.js$/u,
        library: 'bullmq',
        name: 'Repeat',
        watch: ({ prototype }: { prototype: object }) => {
          watchSchedule(prototype, 'updateRepeatableJob', 0, true);
          // Its name in older versions.
          watchSchedule(prototype, 'addNextRepeatableJob', 0, true);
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
  process.on('uncaughtExceptionMonitor', (error) => recordCrash(error));
  watchRejections();
  process.on('exit', sendLastNotes);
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
