import { current, within } from '../notes.js';

type Callback = (this: unknown, ...args: unknown[]) => unknown;

/**
 * A full pool answers from whoever gives a connection back, which would file the query under
 * someone else's request. The answer runs in the context of the code that asked instead.
 */
export function keepContext(pool: object, method: string): void {
  const prototype = pool as Record<string, Callback>;
  const original = Object.hasOwn(pool, method) ? prototype[method] : undefined;
  if (original === undefined) return;
  prototype[method] = function replaygroundConnect(...args) {
    const note = current();
    const callback = args[0];
    if (note !== undefined && typeof callback === 'function')
      args[0] = function inContext(this: unknown, ...answer: unknown[]) {
        return within(note, () => callback.apply(this, answer));
      };
    return original.apply(this, args);
  };
}
