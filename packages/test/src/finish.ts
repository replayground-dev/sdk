// Apps keep connections, servers and timers open, and node:test waits for all of them. Once the
// last test is over, what is still open stops holding the process.
import { AsyncResource, createHook } from 'node:async_hooks';

interface Holder {
  unref(): unknown;
}
const GRACE_MS = 2000;
const REPORT_MS = 500;
/** Hooks that are added from here belong to the whole run, and not to the test that calls. */
const outside = new AsyncResource('ReplaygroundTest');
const open = new Map<number, WeakRef<Holder>>();
let isOver = false;
let isWatching = false;

const isOutput = (holder: object): boolean =>
  [process.stdout, process.stderr].some(
    (stream) => (stream as unknown as { readonly _handle?: object })._handle === holder,
  );
function letGo(holder: Holder | undefined): void {
  if (holder === undefined || isOutput(holder)) return;
  try {
    holder.unref();
  } catch {
    // Closed in the meantime.
  }
}

// Vitest stops its workers by itself.
if (process.env['VITEST'] === undefined)
  createHook({
    destroy: (id) => void open.delete(id),
    init(id, _type, _trigger, resource) {
      if (typeof (resource as Partial<Holder>).unref !== 'function') return;
      const holder = resource as Holder;
      // It is still being made, so it cannot be let go before this returns.
      if (isOver) process.nextTick(letGo, holder);
      else open.set(id, new WeakRef(holder));
    },
  }).enable();

/** Called at the start of a replay, with the stack of the test. */
export function endWithTests(stack: string): void {
  if (isWatching || process.env['VITEST'] !== undefined) return;
  if (
    process.env['NODE_TEST_CONTEXT'] === undefined &&
    !stack.includes('node:internal/test_runner')
  )
    return;
  isWatching = true;
  const { after } = process.getBuiltinModule('node:test');
  outside.runInAsyncScope(() =>
    after(() => {
      isOver = true;
      for (const holder of open.values()) letGo(holder.deref());
      open.clear();
      // For what was opened before this file loaded, or by code that is not JavaScript.
      setTimeout(() => {
        // This is when node:test prints its results and sets the exit code. Without it, a failed
        // run would end like a good one.
        process.emit('beforeExit', Number(process.exitCode ?? 0));
        setTimeout(() => process.exit(), REPORT_MS);
      }, GRACE_MS).unref();
    }),
  );
}
