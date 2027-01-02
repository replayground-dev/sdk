import { begin, current, fail, isRecording, succeed, type Note } from '../notes.js';

/** What clients send by themselves to connect. Showing it would hide the app's own commands. */
const UPKEEP = new Set([
  'asking',
  'auth',
  'client',
  'cluster',
  'command',
  'hello',
  'info',
  'multi',
  'readonly',
  'select',
]);
const MAX_PARTS = 40;
const MAX_LENGTH = 1000;
/** A key is one of the first values, even in a script call or `scan`. */
const KEYS_WITHIN = 8;

const prefixes: string[] = [];
const queues = new Set<string>();
/** BullMQ may share the app's connection, so its commands are told apart by their keys. */
export function addQueueKeys(prefix: string, name: string): void {
  queues.add(`${prefix}:${name}`);
  if (!prefixes.includes(`${prefix}:`)) prefixes.push(`${prefix}:`);
}
function isForQueue(parts: readonly unknown[]): boolean {
  if (prefixes.length === 0) return false;
  for (let index = 0; index < parts.length && index < KEYS_WITHIN; index += 1) {
    const part = parts[index];
    if (typeof part !== 'string') continue;
    for (const prefix of prefixes) {
      if (!part.startsWith(prefix)) continue;
      const end = part.indexOf(':', prefix.length);
      if (queues.has(end === -1 ? part : part.slice(0, end))) return true;
    }
  }
  return false;
}

/** A small plain copy. A long list or value is cut here, so it never crosses to the thread. */
function plain(value: unknown, depth = 0): unknown {
  if (typeof value === 'string')
    return value.length > MAX_LENGTH ? value.slice(0, MAX_LENGTH) : value;
  if (value instanceof Uint8Array)
    return Buffer.from(
      value.buffer,
      value.byteOffset,
      Math.min(value.byteLength, MAX_LENGTH),
    ).toString();
  if (value instanceof Error) return `Error: ${value.message}`;
  if (typeof value !== 'object' || value === null)
    return typeof value === 'number' || typeof value === 'boolean' || value === null
      ? value
      : String(value);
  if (depth > 3) return '[more]';
  if (Array.isArray(value)) return value.slice(0, MAX_PARTS).map((part) => plain(part, depth + 1));
  if (value instanceof Set) return plain([...value], depth);
  const entries = value instanceof Map ? [...value] : Object.entries(value);
  return Object.fromEntries(
    entries.slice(0, MAX_PARTS).map(([key, part]) => [String(plain(key)), plain(part, depth + 1)]),
  );
}

interface Source {
  readonly name: string;
  readonly parts: readonly unknown[];
}
const pack = ({ name, parts }: Source, reply: unknown): unknown[] => [
  name,
  parts.slice(0, MAX_PARTS).map((part) => plain(part)),
  plain(reply),
];

interface Command {
  readonly name: string;
  readonly args: readonly unknown[];
  resolve(value: unknown): unknown;
  reject(error: unknown): unknown;
}
interface Ioredis {
  sendCommand(command: Command, ...rest: unknown[]): unknown;
}
/** A command is sent again after a reconnect, and a cluster passes it on to one of its nodes. */
const known = new WeakSet<Command>();
/** Clients with an open transaction, and whether BullMQ put something in it. */
const batches = new WeakMap<Ioredis, boolean>();

export function watchIoredis(library: { readonly prototype: Ioredis }): void {
  const { sendCommand } = library.prototype;
  library.prototype.sendCommand = function replaygroundCommand(command, ...rest) {
    if (!isRecording() || current() === undefined) return sendCommand.call(this, command, ...rest);
    const name = command.name.toLowerCase();
    if (name === 'multi') batches.set(this, false);
    if (UPKEEP.has(name)) return sendCommand.call(this, command, ...rest);
    if (isForQueue(command.args)) {
      if (batches.has(this)) batches.set(this, true);
      return sendCommand.call(this, command, ...rest);
    }
    if (name === 'exec' || name === 'discard') {
      const isQueueBatch = batches.get(this);
      batches.delete(this);
      if (isQueueBatch === true) return sendCommand.call(this, command, ...rest);
    }

    // Last, because BullMQ sends many commands and none of its own come this far.
    if (known.has(command)) return sendCommand.call(this, command, ...rest);
    known.add(command);
    const note = begin('redis', { name, parts: command.args }, pack);
    // The driver settles its promise through these two, so nothing has to listen to it.
    const { resolve, reject } = command;
    command.resolve = function watched(value) {
      succeed(note, value);
      return resolve.call(this, value);
    };
    command.reject = function watched(error) {
      fail(note, error);
      return reject.call(this, error);
    };
    return sendCommand.call(this, command, ...rest);
  };
}

interface NodeRedis {
  sendCommand(args: readonly unknown[], ...rest: unknown[]): Promise<unknown>;
  _executeCommand(
    command: unknown,
    parser: { readonly redisArgs: readonly unknown[] },
    ...rest: unknown[]
  ): Promise<unknown>;
  _executeMulti(
    commands: readonly { readonly args: readonly unknown[] }[],
    ...rest: unknown[]
  ): Promise<readonly unknown[]>;
  _executePipeline(
    commands: readonly { readonly args: readonly unknown[] }[],
    ...rest: unknown[]
  ): Promise<readonly unknown[]>;
}
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : '');
function open(sent: readonly unknown[]): Note<Source, unknown> | undefined {
  const [first, ...parts] = sent;
  const name = String(first).toLowerCase();
  return UPKEEP.has(name) || isForQueue(parts) ? undefined : begin('redis', { name, parts }, pack);
}

/**
 * All three are awaited inside the client before the app gets its own promise, so listening
 * to them cannot hide an unhandled rejection.
 */
export function watchNodeRedis(library: { readonly prototype: NodeRedis }): void {
  const { prototype } = library;
  const { _executeCommand, sendCommand } = prototype;
  // Version 4 keeps these private.
  if (typeof _executeCommand !== 'function') throw new Error('Not supported');
  /** The client's own methods end in `sendCommand` too, and are noted before that. */
  let isInside = false;
  prototype.sendCommand = function replaygroundSend(args, ...rest) {
    const isNoted = isInside || !isRecording() || current() === undefined || !Array.isArray(args);
    const note = isNoted ? undefined : open(args);
    const running = sendCommand.call(this, args, ...rest);
    if (note === undefined) return running;
    // The app gets this promise, so an error that it does not handle stays unhandled.
    return running.then(
      (reply) => {
        succeed(note, reply);
        return reply;
      },
      (error: unknown) => {
        // The client sends the whole script next, so for the app nothing failed.
        const isFirstUse =
          /^evalsha/iu.test(String(args[0])) && messageOf(error).startsWith('NOSCRIPT');
        if (isFirstUse) succeed(note);
        else fail(note, error);
        throw error;
      },
    );
  };
  prototype._executeCommand = function replaygroundCommand(command, parser, ...rest) {
    const note = isRecording() && current() !== undefined ? open(parser.redisArgs) : undefined;
    isInside = true;
    let running: Promise<unknown>;
    try {
      running = _executeCommand.call(this, command, parser, ...rest);
    } finally {
      isInside = false;
    }
    if (note !== undefined)
      running.then(
        (reply) => succeed(note, reply),
        (error: unknown) => fail(note, error),
      );
    return running;
  };
  for (const method of ['_executeMulti', '_executePipeline'] as const) {
    const original = prototype[method];
    prototype[method] = function replaygroundBatch(commands, ...rest) {
      const notes =
        isRecording() && current() !== undefined ? commands.map(({ args }) => open(args)) : [];
      const running = original.call(this, commands, ...rest);
      if (notes.length > 0)
        running.then(
          (replies) =>
            notes.forEach((note, index) => {
              if (note === undefined) return;
              const reply = replies[index];
              if (reply instanceof Error) fail(note, reply);
              else succeed(note, reply);
            }),
          (error: unknown) => notes.forEach((note) => note !== undefined && fail(note, error)),
        );
      return running;
    };
  }
}
