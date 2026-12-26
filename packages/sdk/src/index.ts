import type { Detail } from '@replayground/protocol';
import { connection, type Addon } from './api.js';

export type { Addon, OpenStep, Reporter } from './api.js';
export {
  defineConfig,
  type Config,
  type Handler,
  type SavedJob,
  type TestSettings,
} from './config.js';
export type { Detail, Layer } from '@replayground/protocol';

/**
 * Adds your own step to the run. Without Replayground attached, it only calls `work`.
 *
 * @example await step('Charge card', { amount: 5900 }, () => payments.charge(order));
 */
export function step<T>(title: string, work: () => T): T;
export function step<T>(title: string, data: unknown, work: () => T): T;
export function step<T>(title: string, dataOrWork: unknown, maybeWork?: () => T): T {
  const work = maybeWork ?? (dataOrWork as () => T);
  const data = maybeWork === undefined ? undefined : dataOrWork;
  const connected = connection();
  return connected === undefined ? work() : connected.step(title, data, work);
}

/** Describes a library that Replayground does not know. Add the result to `replayground.config`. */
export const defineAddon = <TData, TResult = unknown>(
  addon: Addon<TData, TResult>,
): Addon<TData, TResult> => addon;

export const text = (value: string): Detail => ({ text: value, type: 'text' });
export const field = (label: string, value: unknown): Detail => ({
  label,
  type: 'field',
  value: String(value),
});
export const code = (source: string, language?: string): Detail =>
  language === undefined
    ? { code: source, type: 'code' }
    : { code: source, language, type: 'code' };
export const table = (
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
): Detail => ({
  columns,
  rows: rows.map((row) => row.map(String)),
  type: 'table',
});
