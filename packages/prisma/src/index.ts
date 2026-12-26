import { defineAddon, field, type Addon, type Reporter } from '@replayground/sdk';

export interface PrismaCall {
  readonly model: string | undefined;
  readonly operation: string;
  readonly args: unknown;
}
/** The one method of a Prisma client that this package needs. */
interface Extendable {
  $extends(extension: {
    readonly name: string;
    readonly query: {
      $allOperations(call: {
        model?: string;
        operation: string;
        args: unknown;
        query: (args: unknown) => Promise<unknown>;
      }): Promise<unknown>;
    };
  }): unknown;
}

// The config file and the app may each load their own copy of this package.
const KEY = Symbol.for('replayground.prisma');
const shared = globalThis as { [KEY]?: Reporter<PrismaCall, unknown> };

const WORDS: Readonly<Record<string, string>> = {
  aggregate: 'Counted',
  count: 'Counted',
  create: 'Added to',
  createMany: 'Added to',
  createManyAndReturn: 'Added to',
  delete: 'Deleted from',
  deleteMany: 'Deleted from',
  groupBy: 'Counted',
  update: 'Updated',
  updateMany: 'Updated',
  updateManyAndReturn: 'Updated',
  upsert: 'Added or updated',
};
const titleOf = (model: string | undefined, operation: string): string =>
  model === undefined ? 'Ran SQL with Prisma' : `${WORDS[operation] ?? 'Read'} ${model}`;

/** Prisma gives `bigint` for large numbers, which JSON does not have. */
const readable = (args: unknown): unknown => ({
  toJSON: () =>
    JSON.parse(
      JSON.stringify(args ?? {}, (_, value: unknown) =>
        typeof value === 'bigint' ? String(value) : value,
      ),
    ) as unknown,
});

function countOf(result: unknown): number | undefined {
  if (Array.isArray(result)) return result.length;
  if (typeof result === 'number') return result;
  if (typeof result !== 'object') return undefined;
  if (result === null) return 0;
  const { count } = result as { readonly count?: unknown };
  return typeof count === 'number' ? count : 1;
}

/** Add this to `addons` in `replayground.config`. */
const prisma = (): Addon<PrismaCall> =>
  defineAddon<PrismaCall>({
    name: 'Prisma',
    layer: 'database',
    icon: 'database',
    capture: (report) => {
      shared[KEY] = report;
    },
    details: ({ model, operation }, result) => {
      const count = countOf(result);
      return [
        ...(model === undefined ? [] : [field('Model', model)]),
        field('Operation', operation),
        ...(count === undefined ? [] : [field('Rows', count)]),
      ];
    },
  });
export default prisma;

/**
 * Wrap your client with this where you create it. Without Replayground attached you get the
 * same client back, so nothing changes in production.
 *
 * @example export const db = watchPrisma(new PrismaClient());
 */
export function watchPrisma<T extends object>(client: T): T {
  const report = shared[KEY];
  if (report === undefined) return client;
  return (client as unknown as Extendable).$extends({
    name: 'replayground',
    query: {
      async $allOperations({ args, model, operation, query }) {
        return report.step(
          titleOf(model, operation),
          { args: readable(args), model, operation },
          () => query(args),
        );
      },
    },
  }) as T;
}
