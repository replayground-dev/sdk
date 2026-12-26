// Listens in place of the Replayground window, inside the test's own process.
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage, HeldResponse, ServerMessage, StepEvent } from '@replayground/protocol';
import { ignoreServer, prove, type HeldJob } from '@replayground/sdk/testing';

const WAIT_MS = 10_000;
const steps = new Map<string, StepEvent>();
const waiting = new Set<() => void>();
let ready: Promise<typeof import('@replayground/sdk/testing')> | undefined;

/** Only this process knows the key, so nothing else can listen to the test or steer it. */
const key = randomBytes(32).toString('hex');
const nonces = new Set<string>();
let home: string | undefined;
let connected = false;
/** Test runners often stop their workers without a word, so this does not wait for the end. */
const forgetHome = (): void => {
  if (home !== undefined) rmSync(home, { force: true, recursive: true });
};

function listen(): Server {
  const server = createServer((request, response) => {
    const port = request.socket.localPort ?? 0;
    const address = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (address.pathname === '/agent/hello') {
      const nonce = randomBytes(16).toString('hex');
      nonces.add(nonce);
      const proof = prove(key, 'server', port, address.searchParams.get('nonce') ?? '');
      response.end(JSON.stringify({ nonce, proof }));
      return;
    }
    const [nonce = '', proof] = String(request.headers['x-replayground-proof']).split('.');
    if (!nonces.delete(nonce) || proof !== prove(key, 'client', port, nonce)) {
      response.writeHead(403).end();
      return;
    }
    forgetHome();
    connected = true;
    for (const check of waiting) check();
    const settings: ServerMessage = {
      disabledAddons: [],
      hiddenErrors: false,
      mask: [],
      recording: true,
      type: 'settings',
    };
    response.writeHead(200);
    response.write(`${JSON.stringify(settings)}\n`);
    let buffer = '';
    request.setEncoding('utf8');
    request.on('error', () => undefined);
    request.on('data', (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const message = JSON.parse(line) as AgentMessage;
        if (message.type === 'steps') for (const step of message.steps) steps.set(step.id, step);
      }
      for (const check of waiting) check();
    });
    // The test runner should be able to finish while this is still open.
    request.socket.unref();
  });
  ignoreServer(server);
  server.requestTimeout = 0;
  server.listen(0, '127.0.0.1').unref();
  return server;
}

async function until(isDone: () => boolean, what: string): Promise<void> {
  if (isDone()) return;
  await new Promise<void>((resolve, reject) => {
    const check = (): void => {
      if (!isDone()) return;
      clearTimeout(timer);
      waiting.delete(check);
      resolve();
    };
    const timer = setTimeout(() => {
      waiting.delete(check);
      reject(new Error(`The saved test waited ${WAIT_MS / 1000} seconds for ${what}.`));
    }, WAIT_MS);
    waiting.add(check);
  });
}

async function start(): Promise<typeof import('@replayground/sdk/testing')> {
  const server = listen();
  if (!server.listening) await once(server, 'listening');
  process.env['REPLAYGROUND_PORT'] = String((server.address() as AddressInfo).port);
  home = mkdtempSync(join(tmpdir(), 'replayground-test-'));
  process.on('exit', forgetHome);
  writeFileSync(join(home, 'access-key'), key, { mode: 0o600 });
  process.env['REPLAYGROUND_HOME'] = home;
  process.env['REPLAYGROUND'] = '1';
  process.env['REPLAYGROUND_SAVED_TEST'] = '1';
  await import('@replayground/sdk/register');
  return import('@replayground/sdk/testing');
}

/** Turns capture on. Libraries that load before this are not seen. */
export const install = (): Promise<typeof import('@replayground/sdk/testing')> =>
  (ready ??= start());

/** Work of the app itself. It is held like a job, and never counts as part of one. */
export const runApart = async (work: () => unknown): Promise<unknown> =>
  (await install()).runHeld({ data: {}, id: 'setup', name: 'setup', queue: 'setup' }, [], work);

/** Everything the job did, in the order it arrived. Throws what the job throws. */
export async function collect(
  job: HeldJob,
  answers: readonly HeldResponse[],
  work: () => unknown,
): Promise<readonly StepEvent[]> {
  const { runHeld } = await install();
  try {
    await runHeld(job, answers, work);
  } catch (error) {
    // The runner may stop this process right away, and the key would stay on the disk.
    await until(() => connected, 'the SDK to connect').catch(() => undefined);
    throw error;
  }
  const own = (): StepEvent | undefined =>
    [...steps.values()].find((step) => step.job?.id === job.id && step.kind === 'job');
  // Its steps are sent before the job itself is reported as finished, or together with it.
  await until(() => own()?.status === 'ok', 'the steps of the job');
  const context = own()?.contextId;
  const found = [...steps.values()].filter(
    (step) => step.contextId === context && step.kind !== 'job',
  );
  for (const step of found) steps.delete(step.id);
  return found;
}
