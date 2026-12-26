import type { Detail } from '@replayground/protocol';
import type { Addon, Connection, OpenStep } from './api.js';
import {
  begin,
  current,
  fail,
  handleAddonReplays,
  isAddonOn,
  isRecording,
  json,
  now,
  packError,
  succeed,
  takeHold,
  tell,
  within,
  type AddonCommand,
  type Note,
} from './notes.js';

interface Source {
  readonly title: string;
  readonly data: unknown;
  readonly addon: Addon | undefined;
  readonly replayId: string | undefined;
}
/** Steps are read a moment later, when the app may have changed the object. */
function keep(data: unknown): unknown {
  if (Array.isArray(data)) return [...(data as unknown[])];
  const isPlain =
    typeof data === 'object' && data !== null && Object.getPrototypeOf(data) === Object.prototype;
  return isPlain ? { ...data } : data;
}
const pack = ({ title, data, addon, replayId }: Source, result: unknown): unknown[] => {
  let details: readonly Detail[] | undefined;
  try {
    details = addon?.details?.(data, result);
  } catch {
    // A broken add-on loses its details, not the step.
  }
  return [
    title,
    data === undefined ? '' : json(data),
    addon?.layer ?? 'web',
    addon?.name,
    addon?.icon,
    details === undefined ? undefined : JSON.parse(json(details) || '[]'),
    replayId,
    addon?.replay !== undefined,
  ];
};

function run<T>(note: Note, work: () => T): T {
  try {
    const result = within(note, work);
    if (typeof (result as { readonly then?: unknown } | null | undefined)?.then !== 'function') {
      succeed(note, result);
      return result;
    }
    // Returned instead of the original so an unhandled rejection still reaches the app. Query
    // builders start their work in `then`, so that has to happen inside the step too.
    return within(note, () =>
      (result as unknown as Promise<unknown>).then(
        (value) => {
          succeed(note, value);
          return value;
        },
        (error: unknown) => {
          fail(note, error);
          throw error;
        },
      ),
    ) as T;
  } catch (error) {
    fail(note, error);
    throw error;
  }
}

const seen = new WeakSet<object>();
export const customSteps: Connection = {
  step(title, data, work) {
    if (!isRecording()) return work();
    return run(
      begin<Source, unknown>(
        'custom',
        { addon: undefined, data: keep(data), replayId: undefined, title },
        pack,
      ),
      work,
    );
  },
  caught(error) {
    const note = current();
    if (note === undefined || (typeof error === 'object' && error !== null && seen.has(error)))
      return;
    if (typeof error === 'object' && error !== null) seen.add(error);
    tell({
      at: now(),
      context: note.context,
      error: packError(error),
      step: note.id,
      type: 'caught',
    });
  },
};

const addons = new Map<string, Addon>();

function replayAddon({ addon: name, commandId, data }: AddonCommand): void {
  try {
    const addon = addons.get(name);
    if (addon?.replay === undefined)
      throw new Error(`The add-on "${name}" is not loaded in this process.`);
    const input = data === '' ? undefined : (JSON.parse(data) as unknown);
    const note = begin<Source, unknown>(
      'custom',
      { addon, data: input, replayId: commandId, title: `Replay ${name}` },
      pack,
      true,
    );
    note.hold = takeHold(commandId);
    const { replay } = addon;
    void Promise.resolve(run<unknown>(note, () => replay(input))).catch(() => undefined);
    tell({ result: { commandId, ok: true }, type: 'replayed' });
  } catch (error) {
    tell({
      result: {
        commandId,
        message: error instanceof Error ? error.message : String(error),
        ok: false,
      },
      type: 'replayed',
    });
  }
}

export function useAddon(addon: Addon): void {
  if (addons.has(addon.name)) return;
  addons.set(addon.name, addon);
  handleAddonReplays(replayAddon);
  tell({ name: addon.name, replay: addon.replay !== undefined, type: 'addon' });
  const open = (title: string, data: unknown): Note =>
    begin<Source, unknown>(
      'custom',
      { addon, data: keep(data), replayId: undefined, title },
      pack,
    ) as Note;
  addon.capture({
    start(title, data): OpenStep<unknown> {
      if (!isAddonOn(addon.name) || current() === undefined)
        return { end: () => undefined, fail: () => undefined };
      const note = open(title, data);
      return { end: (result) => succeed(note, result), fail: (error) => fail(note, error) };
    },
    step(title, data, work) {
      if (!isAddonOn(addon.name) || current() === undefined) return work();
      return run(open(title, data), work);
    },
  });
}
