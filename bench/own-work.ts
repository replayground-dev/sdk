// Times only the SDK's own work, on stand-in libraries that do nothing. The best of many
// rounds is what the code costs when no other program gets in the way, so the result is
// steady enough to block a change on any computer.
import { channel } from 'node:diagnostics_channel';
import { setTimeout as sleep } from 'node:timers/promises';
import { watchJobs, watchWorker } from '../packages/sdk/dist/libraries/bullmq.js';
import { watchFetch, watchRequests } from '../packages/sdk/dist/libraries/http.js';
import { watchMysql } from '../packages/sdk/dist/libraries/mysql.js';
import { watchNodemailer } from '../packages/sdk/dist/libraries/nodemailer.js';
import { watchPg } from '../packages/sdk/dist/libraries/pg.js';
import { watchPostgres } from '../packages/sdk/dist/libraries/postgres.js';
import { watchIoredis, watchNodeRedis } from '../packages/sdk/dist/libraries/redis.js';
import { begin, flushNow, hasCaughtUp, isRecording, within } from '../packages/sdk/dist/notes.js';
import { FakeServer, home, until } from '../packages/sdk/test/helpers.ts';

const LIMIT_RECORDING_US = 15;
const LIMIT_PAUSED_US = 1;
const STEPS = 20;
const ROUNDS = 1200;

const server = new FakeServer();
process.env['REPLAYGROUND_HOME'] = home;
process.env['REPLAYGROUND_PORT'] = String(await server.listen());

type Work = () => unknown;
const done = Promise.resolve({ count: 1 });
const data = { inviteId: 'inv_1', to: 'dana@acme.test' };

class Query {
  executed = false;
  strings = ['select id, email, name from users where id <> $1 limit 5'];
  args = ['1'];
  resolve = (): void => undefined;
  reject = (): void => undefined;
  handle(): Promise<unknown> {
    this.resolve();
    return done;
  }
}
class Client {
  _Promise = Promise;
  query(
    _text: string,
    _values: unknown[],
    callback: (error: unknown, result: unknown) => void,
  ): void {
    callback(null, { rowCount: 1 });
  }
}
class Connection {
  query(_sql: string, _values: unknown[], callback: (error: unknown, rows: unknown) => void): void {
    callback(null, [{ id: 1 }]);
  }
  execute(): void {}
}
class Ioredis {
  sendCommand(command: { resolve(value: unknown): void }): void {
    command.resolve(reply);
  }
}
const reply = Buffer.from('{"id":1,"email":"dana@acme.test"}');
class NodeRedis {
  _executeCommand(_command: unknown, _parser: { redisArgs: string[] }): Promise<unknown> {
    return done;
  }
  _executeMulti(): Promise<unknown[]> {
    return Promise.resolve([]);
  }
  _executePipeline(): Promise<unknown[]> {
    return Promise.resolve([]);
  }
}
class Mail {
  sendMail(_message: object, callback: (error: unknown, info: unknown) => void): void {
    callback(null, {});
  }
}
class Job {
  static create(): Promise<{ id: string }> {
    return Promise.resolve({ id: '1' });
  }
  static createBulk(): Promise<never[]> {
    return Promise.resolve([]);
  }
}
class Worker {
  name = 'email';
  opts = {};
  callProcessJob(): Promise<unknown> {
    return done;
  }
  waitUntilReady(): Promise<unknown> {
    return done;
  }
}
const request = (): object => ({
  headers: { accept: '*/*', host: 'localhost' },
  method: 'GET',
  rawHeaders: ['Accept', '*/*', 'Host', 'localhost'],
  socket: { localPort: 3000 },
  url: '/members',
});
const headers = ['content-type', 'application/json', 'date', 'Fri, 25 Dec 2026 10:00:00 GMT'].map(
  (part) => Buffer.from(part),
);
const chunk = Buffer.from('{"ok":true}');

/** The same calls with the library as it is and with the SDK watching it. */
const cases: Record<string, readonly [Work, Work]> = {};
function add(name: string, watch: () => void, work: Work): void {
  cases[name] = [work, watch];
}
const mail = new Mail();
const client = new Client();
const worker = new Worker();
const mysql = new Connection();
const ioredis = new Ioredis();
const nodeRedis = new NodeRedis();
const job = { attemptsMade: 0, data, id: '1', name: 'send-invite', opts: { attempts: 5 } };
add(
  'postgres',
  () => watchPostgres(Query as never),
  () => void new Query().handle(),
);
add(
  'pg',
  () => watchPg(Client as never),
  () => client.query('select 1', [1], () => undefined),
);
add(
  'mysql2',
  () => watchMysql(Connection as never),
  () => mysql.query('select ?', [1], () => undefined),
);
add(
  'ioredis',
  () => watchIoredis(Ioredis as never),
  () => ioredis.sendCommand({ args: ['user:1'], name: 'get', resolve: () => undefined } as never),
);
add(
  'node-redis',
  () => watchNodeRedis(NodeRedis as never),
  () => nodeRedis._executeCommand(undefined, { redisArgs: ['GET', 'user:1'] }),
);
add(
  'email',
  () => watchNodemailer(Mail as never),
  () => mail.sendMail({ html: '<b>Hi</b>', subject: 'Hi', to: 'd@b.c' }, () => undefined),
);
add(
  'enqueue',
  () => watchJobs(Job as never),
  () => (Job.create as (...args: unknown[]) => unknown)({ name: 'email' }, 'send-invite', data),
);
add(
  'job',
  () => watchWorker(Worker as never),
  () => (worker.callProcessJob as (...args: unknown[]) => unknown)(job),
);
const send = (name: string, message: object): void => channel(name).publish(message);
add('request', watchRequests, () => {
  const response = { on: () => undefined, statusCode: 200 };
  send('http.server.request.start', { request: request(), response, server });
  send('http.server.response.finish', { response });
});
add('fetch', watchFetch, () => {
  const call = { method: 'GET', origin: 'http://localhost:4000', path: '/charge' };
  send('undici:request:create', { request: call });
  send('undici:request:headers', { request: call, response: { headers, statusCode: 200 } });
  send('undici:request:bodyChunkReceived', { chunk, request: call });
  send('undici:request:trailers', { request: call });
});

/** Microseconds for each step, in the quietest rounds. Handing the notes over is included. */
async function time(work: Work): Promise<number> {
  const rounds: number[] = [];
  const parent = begin('request', {}, () => ['GET', '/', {}, undefined, 200, 1, false], true);
  for (let round = 0; round < ROUNDS; round += 1) {
    const before = process.threadCpuUsage();
    const from = performance.now();
    within(parent as never, () => {
      for (let step = 0; step < STEPS; step += 1) work();
    });
    await null;
    globalThis.__flushNotes?.();
    const spent = performance.now() - from;
    const after = process.threadCpuUsage(before);
    // A round that another program interrupted takes longer than the CPU time it used.
    if (spent < (after.user + after.system) / 1000 + 0.05) rounds.push(spent * 1000);
    do await sleep(0);
    while (!hasCaughtUp());
  }
  rounds.sort((a, b) => a - b);
  return (rounds[Math.floor(rounds.length * 0.1)] ?? 0) / STEPS;
}

declare global {
  var __flushNotes: (() => void) | undefined;
}

let failed = false;
console.log(
  `The SDK's own work for each step. Limits: ${LIMIT_RECORDING_US} µs recording, ${LIMIT_PAUSED_US} µs paused.\n`,
);
const before = new Map<string, number>();
for (const [name, [work]] of Object.entries(cases)) before.set(name, await time(work));
for (const [, watch] of Object.values(cases)) watch();
await until(() => server.connected, 'the SDK to connect');
globalThis.__flushNotes = flushNow;
const recording = new Map<string, number>();
for (const [name, [work]] of Object.entries(cases))
  recording.set(name, (await time(work)) - (before.get(name) ?? 0));
globalThis.__flushNotes = undefined;
server.send({ ...server.settings, recording: false });
await until(() => !isRecording(), 'recording to pause');
for (const [name, [work]] of Object.entries(cases)) {
  const paused = (await time(work)) - (before.get(name) ?? 0);
  const active = recording.get(name) ?? 0;
  const over = active > LIMIT_RECORDING_US || paused > LIMIT_PAUSED_US;
  failed ||= over;
  console.log(
    `${name.padEnd(11)} recording ${active.toFixed(1).padStart(5)} µs   paused ${paused.toFixed(1).padStart(5)} µs   ${over ? 'OVER THE LIMIT' : 'ok'}`,
  );
}
if (server.dropped > 0) {
  console.log(`\n${server.dropped} steps were dropped, so these numbers are too low.`);
  failed = true;
}
server.close();
process.exit(failed ? 1 : 0);
