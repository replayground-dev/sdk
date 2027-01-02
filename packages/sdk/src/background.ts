// The second thread. It reads and masks what the app noted, and talks to the local server.
import { randomBytes } from 'node:crypto';
import { request, type ClientRequest } from 'node:http';
import { Session } from 'node:inspector';
import os from 'node:os';
import { basename } from 'node:path';
import process from 'node:process';
import { parentPort, workerData } from 'node:worker_threads';
import {
  DEFAULT_PORT,
  PROTOCOL_VERSION,
  REPLAY_HEADER,
  type AgentMessage,
  type HiddenError,
  type ProcessInfo,
  type ReplayCommand,
  type SavedRow,
  type ServerMessage,
  type StepEvent,
} from '@replayground/protocol';
import { isProof, prove, readAccessKey } from './access.js';
import { maskFields, setMaskedNames } from './mask.js';
import type { FromBackground, ToBackground } from './notes.js';
import { readError, readNote, stepId, type SealedRequest } from './read.js';
import { seal, unseal } from './seal.js';
import type { Undoable } from './undo.js';

const SDK_VERSION = '0.1.0';
const RECONNECT_MS = 1000;
const MAX_WAITING_STEPS = 5000;
const HELLO_MS = 5000;
const MAX_HELLO = 4096;
const serverPort = Number(process.env['REPLAYGROUND_PORT'] ?? DEFAULT_PORT);
const MAX_LINE = 64 * 1024 * 1024;
const MAX_CAUGHT_PER_SECOND = 40;

/**
 * Waits until the first connection. On a busy computer, a thread that starts out this low is not
 * ready yet when an app stops early, and the last steps would be lost.
 */
function stepBack(): void {
  // Only Linux gives each thread its own priority. Elsewhere this would slow down the app.
  if (process.platform !== 'linux' || isExiting) return;
  try {
    // The lowest would hardly get a turn next to an app that hangs on a busy computer.
    os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Some containers forbid it.
  }
}

const port = parentPort as NonNullable<typeof parentPort>;
const { gate, origin } = workerData as { readonly gate: Int32Array; readonly origin: number };
const root = process.env['REPLAYGROUND_ROOT'] ?? process.cwd();
const id = randomBytes(5).toString('hex');
let name = process.env['REPLAYGROUND_NAME'] ?? basename(process.cwd());
let ownMask: readonly string[] = [];
const MAX_SHOWN_ROWS = 50;
const libraries = new Set<string>();
const queues = new Set<string>();
const addons = new Map<string, boolean>();

let up: ClientRequest | undefined;
let connected = false;
let steps: StepEvent[] = [];
let dropped = 0;

const toApp = (message: FromBackground): void => port.postMessage(message);
const write = (message: AgentMessage, done?: () => void): void => {
  if (connected) up?.write(`${JSON.stringify(message)}\n`, done);
};

let isExiting = false;
/** True from the first question to the server until the connection is open or given up. */
let isConnecting = false;
/** Lets the app end. */
function openGate(): void {
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
}

function hello(): void {
  const info: ProcessInfo = {
    addons: [...addons].map(([addon, replay]) => ({ name: addon, replay })),
    id,
    libraries: [...libraries],
    name,
    node: process.version,
    pid: process.pid,
    queues: [...queues],
    startedAt: Date.now() - process.uptime() * 1000,
    root,
    sdk: SDK_VERSION,
    version: PROTOCOL_VERSION,
  };
  write({ process: info, type: 'hello' });
}

function sendSteps(): void {
  if (!connected || (steps.length === 0 && dropped === 0 && !isExiting)) return;
  write({ dropped, steps, type: 'steps' }, isExiting ? openGate : undefined);
  steps = [];
  dropped = 0;
}

/* Hidden errors: a debugger session on the app's thread, open only while the switch is on. */
let session: Session | undefined;
let caught: HiddenError[] = [];
let caughtThisSecond = 0;

function findHiddenErrors(on: boolean): void {
  if (!on) {
    session?.disconnect();
    session = undefined;
    return;
  }
  if (session !== undefined) return;
  const opened = new Session();
  try {
    opened.connectToMainThread();
  } catch {
    return;
  }
  session = opened;
  const pauseOn = (state: 'all' | 'none'): void =>
    opened.post('Debugger.setPauseOnExceptions', { state });
  opened.on('Debugger.paused', ({ params }) => {
    const { objectId } = (params.data ?? {}) as { readonly objectId?: string };
    const isNodeItself = params.callFrames[0]?.url.startsWith('node:') === true;
    caughtThisSecond += 1;
    if (objectId !== undefined && !isNodeItself) {
      opened.post('Runtime.callFunctionOn', {
        functionDeclaration: 'function(){globalThis[Symbol.for("replayground")]?.caught(this)}',
        objectId,
        silent: true,
      });
    }
    // An app that throws in a loop must not be held up by this.
    if (caughtThisSecond === MAX_CAUGHT_PER_SECOND) pauseOn('none');
    opened.post('Debugger.resume');
  });
  opened.post('Debugger.enable', () => {
    opened.post('Debugger.setBlackboxPatterns', { patterns: ['^node:'] }, () => pauseOn('all'));
  });
  const timer = setInterval(() => {
    if (session !== opened) return clearInterval(timer);
    if (caughtThisSecond >= MAX_CAUGHT_PER_SECOND) pauseOn('all');
    caughtThisSecond = 0;
  }, 1000);
}

function answer(commandId: string, error?: unknown): void {
  const message = error instanceof Error ? error.message : undefined;
  write({
    result: { commandId, ok: error === undefined, ...(message === undefined ? {} : { message }) },
    type: 'replayed',
  });
}

/** Sends the original request to the app again, from this thread. */
function replayRequest(command: Extract<ReplayCommand, { kind: 'request' }>): void {
  const original = unseal(command.sealed) as SealedRequest;
  // An older version could lose it, and without one the request would go to port 80.
  if (!Number.isInteger(original.port))
    return answer(
      command.commandId,
      new Error('This request was recorded without its port. Make it once more, then replay it.'),
    );
  const body =
    command.body === undefined ? Buffer.from(original.body, 'base64') : Buffer.from(command.body);
  const { connection: _, 'transfer-encoding': __, ...headers } = original.headers;
  const outgoing = request({
    headers: {
      ...headers,
      'content-length': String(body.byteLength),
      [REPLAY_HEADER]: command.commandId,
    },
    host: '127.0.0.1',
    method: original.method,
    path: original.url,
    port: original.port,
  });
  outgoing.on('response', (response) => {
    response.resume();
    answer(command.commandId);
  });
  outgoing.on('error', () =>
    answer(command.commandId, new Error('The app did not answer. Is it running?')),
  );
  outgoing.end(body);
}

/** Requests that wait until the rows of the database were read. */
const tracked = new Map<string, () => void>();

function onServer(message: ServerMessage): void {
  if (message.type === 'settings') {
    setMaskedNames([...ownMask, ...message.mask]);
    toApp({ disabledAddons: message.disabledAddons, on: message.recording, type: 'recording' });
    findHiddenErrors(message.recording && message.hiddenErrors);
    return;
  }
  if (message.type === 'rows') return toApp(message);
  if (message.type === 'undo') {
    try {
      return toApp({
        commandId: message.commandId,
        type: 'undo',
        undo: unseal(message.sealed) as Undoable,
      });
    } catch (error) {
      return answer(message.commandId, error);
    }
  }
  const { command } = message;
  try {
    if (command.kind === 'job') return toApp({ command, type: 'replay' });
    if (command.hold !== undefined)
      toApp({ key: command.commandId, responses: command.hold, type: 'hold' });
    if (command.kind === 'request') {
      if (command.track !== true) return replayRequest(command);
      tracked.set(command.commandId, () => replayRequest(command));
      return toApp({ key: command.commandId, type: 'track' });
    }
    toApp({
      addon: command.addon,
      commandId: command.commandId,
      data: String(unseal(command.sealed)),
      type: 'replay-addon',
    });
  } catch (error) {
    answer(command.commandId, error);
  }
}

/** Finds out whether the program on the port knows the key, before it gets anything. */
function connect(): void {
  const key = readAccessKey();
  const retry = (): void => {
    isConnecting = false;
    if (isExiting) return openGate();
    setTimeout(askToConnect, RECONNECT_MS);
  };
  isConnecting = true;
  if (key === undefined) return retry();
  let over = false;
  const refused = (): void => {
    if (over) return;
    over = true;
    asking.destroy();
    retry();
  };
  const nonce = randomBytes(16).toString('hex');
  const asking = request({
    headers: { 'x-replayground': '1' },
    host: '127.0.0.1',
    path: `/agent/hello?nonce=${nonce}`,
    port: serverPort,
    timeout: HELLO_MS,
  });
  asking.on('timeout', refused);
  asking.on('error', refused);
  asking.on('close', refused);
  asking.on('response', (response) => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', (chunk: string) => {
      body += chunk;
      if (body.length > MAX_HELLO) refused();
    });
    response.on('end', () => {
      if (over) return;
      try {
        const answer = JSON.parse(body) as { readonly proof?: unknown; readonly nonce?: unknown };
        if (
          !isProof(answer.proof, prove(key, 'server', serverPort, nonce)) ||
          typeof answer.nonce !== 'string' ||
          !/^[\w-]{16,128}$/u.test(answer.nonce)
        )
          return refused();
        over = true;
        open(`${answer.nonce}.${prove(key, 'client', serverPort, answer.nonce)}`);
      } catch {
        refused();
      }
    });
  });
  asking.end();
}
/** Only the app's own thread sees when the app turns itself into a production one. */
const askToConnect = (): void => toApp({ type: 'may-connect' });

function open(proof: string): void {
  let over = false;
  const lost = (): void => {
    if (over) return;
    over = true;
    connected = false;
    isConnecting = false;
    if (isExiting) openGate();
    steps = [];
    findHiddenErrors(false);
    // With nobody listening, every hook in the app stops after one check.
    toApp({ disabledAddons: [], on: false, type: 'recording' });
    setTimeout(askToConnect, RECONNECT_MS);
  };
  const outgoing = request({
    headers: {
      'content-type': 'application/x-ndjson',
      'x-replayground': '1',
      'x-replayground-proof': proof,
    },
    host: '127.0.0.1',
    method: 'POST',
    path: '/agent/connect',
    port: serverPort,
  });
  outgoing.setNoDelay(true);
  outgoing.on('error', lost);
  outgoing.on('close', lost);
  outgoing.on('response', (response) => {
    if (response.statusCode !== 200) return void outgoing.destroy();
    let buffer = '';
    response.setEncoding('utf8');
    response.on('data', (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      if (buffer.length > MAX_LINE) return void outgoing.destroy();
      for (const line of lines) {
        if (line === '') continue;
        try {
          const message = JSON.parse(line) as ServerMessage;
          if (!connected) {
            if (message.type !== 'settings') throw new TypeError('Not Replayground');
            connected = true;
            isConnecting = false;
            up = outgoing;
            hello();
            sendSteps();
            stepBack();
          }
          onServer(message);
        } catch {
          return void outgoing.destroy();
        }
      }
    });
    response.on('close', lost);
    response.on('error', lost);
  });
  outgoing.flushHeaders();
}

port.on('message', (message: ToBackground) => {
  switch (message.type) {
    case 'connect':
      return connect();
    case 'exit':
      isExiting = true;
      if (connected) return sendSteps();
      // The app can no longer answer whether this may connect. It checked before it said this.
      return isConnecting ? undefined : connect();
    case 'notes': {
      dropped += message.dropped;
      for (const note of message.notes) {
        try {
          const step = readNote(note, id, origin);
          if (step !== undefined) steps.push(step);
        } catch {
          dropped += 1;
        }
      }
      if (steps.length > MAX_WAITING_STEPS)
        dropped += steps.splice(0, steps.length - MAX_WAITING_STEPS).length;
      sendSteps();
      return toApp({ type: 'read' });
    }
    case 'library':
      libraries.add(message.name);
      return hello();
    case 'queue':
      queues.add(message.name);
      return hello();
    case 'addon':
      addons.set(message.name, message.replay);
      return hello();
    case 'config':
      name = process.env['REPLAYGROUND_NAME'] ?? message.name ?? name;
      ownMask = message.mask;
      setMaskedNames(ownMask);
      return hello();
    case 'caught':
      caught.push({
        at: origin + message.at,
        contextId: stepId(id, message.context),
        error: readError(message.error),
        stepId: stepId(id, message.step),
      });
      if (caught.length === 1) {
        setTimeout(() => {
          write({ errors: caught, type: 'hidden' });
          caught = [];
        }, 50);
      }
      return undefined;
    case 'rows':
      return write({
        requestId: message.requestId,
        rows: Object.fromEntries(
          message.rows.map(([table, rows]) => [
            table,
            rows.map((row) => maskFields(row) as SavedRow),
          ]),
        ),
        type: 'rows',
        ...(message.unread.length === 0 ? {} : { unread: message.unread }),
        ...(message.isReady ? {} : { notReady: true as const }),
      });
    case 'tracked': {
      const start = tracked.get(message.key);
      tracked.delete(message.key);
      return start?.();
    }
    case 'changes': {
      const { missed, rows, undo } = message.changes;
      return write({
        missed,
        rows: rows.slice(0, MAX_SHOWN_ROWS).map(({ key, ...row }) => ({
          ...row,
          key: Object.values(maskFields(key) as object)
            .map(String)
            .join(', '),
        })),
        stepId: stepId(id, message.step),
        total: rows.length,
        type: 'changes',
        ...(rows.length === 0 ? {} : { sealed: seal(undo) }),
      });
    }
    case 'replayed':
      return write({ result: message.result, type: 'replayed' });
  }
});
askToConnect();
