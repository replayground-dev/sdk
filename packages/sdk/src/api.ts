// The app may bundle its own copy of this package, so both copies meet on a global symbol.
import type { Detail, Layer } from '@replayground/protocol';

export interface OpenStep<TResult> {
  readonly end: (result?: TResult) => void;
  readonly fail: (error: unknown) => void;
}
export interface Reporter<TData, TResult> {
  /** Runs `work` as a step. Steps started inside it appear under it. */
  readonly step: <T extends TResult>(
    title: string,
    data: TData,
    work: () => T | Promise<T>,
  ) => T | Promise<T>;
  /** For libraries that report the start and the end separately. */
  readonly start: (title: string, data: TData) => OpenStep<TResult>;
}
export interface Addon<TData = unknown, TResult = unknown> {
  readonly name: string;
  readonly layer: Layer;
  /** A Lucide icon name. The window falls back to the layer's icon. */
  readonly icon?: string;
  readonly capture: (report: Reporter<TData, TResult>) => void;
  readonly details?: (data: TData, result: TResult | undefined) => readonly Detail[];
  /** Runs the step again with its original data. Without it the step has no Replay button. */
  readonly replay?: (data: TData) => unknown;
}
export interface Connection {
  readonly step: <T>(title: string, data: unknown, work: () => T) => T;
  readonly caught: (error: unknown) => void;
}

const KEY = Symbol.for('replayground');
export const connection = (): Connection | undefined => (globalThis as { [KEY]?: Connection })[KEY];
export const setConnection = (value: Connection): void => {
  Object.defineProperty(globalThis, KEY, { value });
};
