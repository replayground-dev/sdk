// Runs on the app's own thread, so it only keeps references and times. Reading, masking
// and sending happen in background.ts.
import { AsyncLocalStorage } from 'node:async_hooks';
import { Worker } from 'node:worker_threads';
import type {
  HeldResponse,
  JobRef,
  ReadQuery,
  ReplayCommand,
  ReplayResult,
  SavedRow,
} from '@replayground/protocol';
import type { Changes, Undoable } from './undo.js';

/** Turns the objects a note points at into plain values that can cross to the other thread. */
export type Pack<TSource, TResult> = (source: TSource, result: TResult | undefined) => unknown[];

export interface Note<TSource = unknown, TResult = unknown> {
  readonly id: number;
  readonly context: number;
  readonly parent: number;
  readonly kind: string;
  readonly start: number;
  readonly source: TSource;
  /** A method, so a note of any library fits where the kind does not matter. */
  pack(source: TSource, result: TResult | undefined): unknown[];
  end: number;
  result: TResult | undefined;
  error: unknown;
  failed: boolean;
  queued: boolean;
  logs: unknown[] | undefined;
  /** Set during a replay that must not reach the outside. Steps inherit it. */
  hold: Hold | undefined;
  /** Set during a replay whose database changes can be undone. Steps inherit it. */
  tracker: { readonly notes: Note[] } | undefined;
  held: boolean;
}

export interface Hold {
  readonly responses: HeldResponse[];
}

export type PackedError = readonly [name: string, message: string, stack: string, code: string];
export type PackedNote = readonly [
  id: number,
  context: number,
  parent: number,
  kind: string,
  start: number,
  end: number,
  values: readonly unknown[],
  error: PackedError | undefined,
  logs: readonly unknown[] | undefined,
  held: boolean,
];

export type ToBackground =
  | { readonly type: 'connect' }
  | { readonly type: 'notes'; readonly notes: readonly PackedNote[]; readonly dropped: number }
  | { readonly type: 'library'; readonly name: string }
  | { readonly type: 'queue'; readonly name: string }
  | { readonly type: 'addon'; readonly name: string; readonly replay: boolean }
  | { readonly type: 'config'; readonly name: string | undefined; readonly mask: readonly string[] }
  | {
      readonly type: 'caught';
      readonly context: number;
      readonly step: number;
      readonly at: number;
      readonly error: PackedError;
    }
  | { readonly type: 'replayed'; readonly result: ReplayResult }
  | {
      readonly type: 'rows';
      readonly requestId: string;
      readonly rows: readonly (readonly [table: string, rows: readonly SavedRow[]])[];
      readonly unread: readonly string[];
      readonly isReady: boolean;
    }
  /** The rows were read, so the replay may start. */
  | { readonly type: 'tracked'; readonly key: string }
  | { readonly type: 'changes'; readonly step: number; readonly changes: Changes };

export type FromBackground =
  /** Asks before every connection. */
  | { readonly type: 'may-connect' }
  | { readonly type: 'recording'; readonly on: boolean; readonly disabledAddons: readonly string[] }
  | { readonly type: 'read' }
  | { readonly type: 'hold'; readonly key: string; readonly responses: readonly HeldResponse[] }
  | { readonly type: 'track'; readonly key: string }
  | { readonly type: 'undo'; readonly commandId: string; readonly undo: Undoable }
  | { readonly type: 'replay'; readonly command: JobCommand }
  | { readonly type: 'rows'; readonly requestId: string; readonly reads: readonly ReadQuery[] }
  | {
      readonly type: 'replay-addon';
      readonly commandId: string;
      readonly addon: string;
      readonly data: string;
    };
export type JobCommand = Extract<ReplayCommand, { kind: 'job' }>;
export type AddonCommand = Extract<FromBackground, { type: 'replay-addon' }>;

/** The rest of the app's environment, which may hold secrets, never reaches the thread. */
const PASSED_ON = [
  'HOME',
  'USERPROFILE',
  'REPLAYGROUND_HOME',
  'REPLAYGROUND_NAME',
  'REPLAYGROUND_PORT',
  'REPLAYGROUND_ROOT',
];
const FLUSH_MS = 60;
/**
 * While the app is busy, notes wait. Reading them on the other thread at the same moment would
 * take processor cache from the very request that is being recorded.
 */
const MAX_WAIT_MS = 600;
const MAX_BATCH = 500;
const MAX_WAITING = 5000;
const MAX_UNREAD = 20;
const MAX_LOGS = 200;

const storage = new AsyncLocalStorage<Note | undefined>();
let recording = true;
let nextId = 0;
let waiting: Note[] = [];
let dropped = 0;
let unread = 0;
let timer: NodeJS.Timeout | undefined;
let waited = 0;
let changes = 0;
let changesBefore = 0;
let background: Worker | undefined;
let failed = false;
let onReplay: ((command: JobCommand) => void) | undefined;
let onAddonReplay: ((command: AddonCommand) => void) | undefined;
let onHold: (() => void) | undefined;
let onRows: ((requestId: string, reads: readonly ReadQuery[]) => void) | undefined;
let onTrack: ((key: string) => void) | undefined;
let onUndo: ((commandId: string, undo: Undoable) => void) | undefined;
let disabledAddons: readonly string[] = [];
const holds = new Map<string, Hold>();

/** Apps often set this after the SDK has loaded, so it is read again each time. */
export const isProduction = (): boolean =>
  process.env.NODE_ENV?.trim().toLowerCase() === 'production';
export const now = (): number => performance.now();
export const isRecording = (): boolean => recording;
export const current = (): Note | undefined => storage.getStore();
/**
 * Whether a hook has nothing to do. A held replay goes on being held when recording is paused or
 * the window closes in the middle of it, because what it promised not to send must stay here.
 */
export function isIdle(): boolean {
  const note = storage.getStore();
  return note === undefined || (!recording && note.hold === undefined);
}
export const enter = (note: Note | undefined): void => storage.enterWith(note);
/** Work of the SDK itself, which belongs to no step. */
export const outside = <T>(work: () => T): T => storage.run(undefined, work);
export const within = <T>(note: Note, work: () => T): T => storage.run(note, work);
export const handleReplays = (handler: (command: JobCommand) => void): void => {
  onReplay = handler;
};
export const handleAddonReplays = (handler: (command: AddonCommand) => void): void => {
  onAddonReplay = handler;
};
/** Runs once, the first time a replay has to hold outside calls. */
export const handleHold = (handler: () => void): void => {
  onHold = handler;
};
export const handleRows = (
  handler: (requestId: string, reads: readonly ReadQuery[]) => void,
): void => {
  onRows = handler;
};
export const handleUndo = (
  track: (key: string) => void,
  undo: (commandId: string, what: Undoable) => void,
): void => {
  onTrack = track;
  onUndo = undo;
};
export const isAddonOn = (name: string): boolean => recording && !disabledAddons.includes(name);
export const prepareHold = (): void => {
  onHold?.();
  onHold = undefined;
};
export const hold = (key: string, responses: readonly HeldResponse[]): void => {
  prepareHold();
  holds.set(key, { responses: [...responses] });
};
export const isHolding = (): boolean => holds.size > 0;
export function takeHold(key: string): Hold | undefined {
  if (holds.size === 0) return undefined;
  const found = holds.get(key);
  holds.delete(key);
  return found;
}

/** Stops for good. The app must keep working whatever goes wrong in here. */
export function turnOff(): void {
  failed = true;
  recording = false;
  waiting = [];
  void background?.terminate();
}

function start(): Worker | undefined {
  if (background !== undefined || failed) return background;
  try {
    background = new Worker(new URL('./background.js', import.meta.url), {
      // Empty on purpose, so the thread does not load this SDK again.
      execArgv: [],
      // A name with no value would arrive as the text "undefined".
      env: Object.fromEntries(
        PASSED_ON.flatMap((name) => {
          const value = process.env[name];
          return value === undefined ? [] : [[name, value]];
        }),
      ),
      name: 'replayground',
      resourceLimits: { maxOldGenerationSizeMb: 128 },
      workerData: { origin: performance.timeOrigin },
    });
    background.on('message', (message: FromBackground) => {
      if (isProduction()) return turnOff();
      switch (message.type) {
        case 'may-connect':
          tell({ type: 'connect' });
          break;
        case 'recording':
          recording = message.on;
          ({ disabledAddons } = message);
          break;
        case 'read':
          unread -= 1;
          break;
        case 'hold':
          hold(message.key, message.responses);
          break;
        case 'replay':
          onReplay?.(message.command);
          break;
        case 'track':
          onTrack?.(message.key);
          break;
        case 'undo':
          onUndo?.(message.commandId, message.undo);
          break;
        case 'rows':
          onRows?.(message.requestId, message.reads);
          break;
        case 'replay-addon':
          onAddonReplay?.(message);
      }
    });
    background.on('error', turnOff);
    background.unref();
  } catch {
    turnOff();
  }
  return background;
}

export function tell(message: ToBackground): void {
  start()?.postMessage(message);
}

function text(value: unknown): string {
  return typeof value === 'string'
    ? value
    : value === undefined || value === null
      ? ''
      : String(value);
}

export function packError(error: unknown): PackedError {
  try {
    let cause = error;
    // Wrappers say what was attempted. The innermost error says why it failed.
    for (
      let depth = 0;
      depth < 8 && cause instanceof Error && cause.cause instanceof Error;
      depth += 1
    ) {
      cause = cause.cause;
    }
    if (typeof cause !== 'object' || cause === null) return ['Error', text(cause), '', ''];
    const { name, message, stack, code } = cause as Record<string, unknown>;
    return [text(name) || 'Error', text(message), text(stack), text(code)];
  } catch {
    return ['Error', 'The error could not be read.', '', ''];
  }
}

function flush(): void {
  timer = undefined;
  if (isProduction()) return turnOff();
  const notes = waiting;
  waiting = [];
  for (const note of notes) note.queued = false;
  if (unread >= MAX_UNREAD) {
    dropped += notes.length;
    return;
  }
  try {
    const packed: PackedNote[] = [];
    for (const note of notes) {
      try {
        packed.push([
          note.id,
          note.context,
          note.parent,
          note.kind,
          note.start,
          note.end,
          note.pack(note.source, note.result),
          note.failed ? packError(note.error) : undefined,
          note.logs,
          note.held,
        ]);
      } catch {
        // One object that cannot be read must not cost the steps around it.
        dropped += 1;
      }
    }
    unread += 1;
    tell({ dropped, notes: packed, type: 'notes' });
    dropped = 0;
  } catch {
    dropped += notes.length;
  }
}

/** For the speed check, which must not time rounds where notes are thrown away. */
export const hasCaughtUp = (): boolean => unread === 0;
/** For the speed check, which has to count this work too. */
export function flushNow(): void {
  clearTimeout(timer);
  flush();
}

function flushWhenQuiet(): void {
  waited += FLUSH_MS;
  if (changes !== changesBefore && waited < MAX_WAIT_MS && waiting.length < MAX_BATCH) {
    changesBefore = changes;
    timer?.refresh();
    return;
  }
  flush();
}

function queue(note: Note): void {
  changes += 1;
  if (note.queued) return;
  if (waiting.length >= MAX_WAITING) {
    dropped += 1;
    return;
  }
  note.queued = true;
  waiting.push(note);
  if (timer !== undefined) return;
  waited = 0;
  changesBefore = changes;
  timer = setTimeout(flushWhenQuiet, FLUSH_MS).unref();
}

/** Starts a step. Without `root`, the step belongs to whatever is running now. */
export function begin<TSource, TResult>(
  kind: string,
  source: TSource,
  pack: Pack<TSource, TResult>,
  root = false,
): Note<TSource, TResult> {
  const parent = root ? undefined : storage.getStore();
  const id = (nextId += 1);
  const note: Note<TSource, TResult> = {
    id,
    context: parent === undefined ? id : parent.context,
    parent: parent === undefined ? 0 : parent.id,
    kind,
    start: performance.now(),
    source,
    pack,
    end: 0,
    result: undefined,
    error: undefined,
    failed: false,
    queued: false,
    logs: undefined,
    hold: parent?.hold,
    tracker: parent?.tracker,
    held: false,
  };
  if (kind === 'query') note.tracker?.notes.push(note as Note);
  queue(note as Note);
  return note;
}

export function succeed<TSource, TResult>(note: Note<TSource, TResult>, result?: TResult): void {
  if (note.end !== 0) return;
  note.end = performance.now();
  note.result = result;
  queue(note as Note);
}

export function fail<TSource, TResult>(
  note: Note<TSource, TResult>,
  error: unknown,
  result?: TResult,
): void {
  if (note.end !== 0) return;
  note.end = performance.now();
  note.failed = true;
  note.error = error;
  note.result = result;
  queue(note as Note);
}

export function log(note: Note, stream: 'stdout' | 'stderr', line: string): void {
  note.logs ??= [];
  if (note.logs.length >= MAX_LOGS * 3) return;
  note.logs.push(performance.now(), stream, line.length > 2000 ? line.slice(0, 2000) : line);
  queue(note);
}

/** Jobs are read as JSON by the worker anyway, so this is the exact data it will get. */
export function json(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

export const jobRef = (
  owner: { readonly name: string; readonly opts?: { readonly prefix?: string } },
  id: unknown,
): JobRef => ({
  id: text(id),
  prefix: owner.opts?.prefix ?? 'bull',
  queue: owner.name,
});
