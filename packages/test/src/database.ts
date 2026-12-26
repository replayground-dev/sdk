import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SavedRow, SavedRows } from '@replayground/protocol';
import { quoteTable } from '@replayground/sdk/testing';

type Run = (sql: string, params?: readonly unknown[]) => Promise<readonly SavedRow[]>;
interface Database {
  /** Empties the tables of the test, then puts the saved rows in. */
  readonly fill: (rows: SavedRows) => Promise<void>;
  readonly close: () => Promise<void>;
}

/** The app's own driver is used, so this package does not bring another one. */
async function connect(
  address: string,
  places: readonly string[],
): Promise<{ run: Run; close: () => Promise<void> }> {
  const load = async (name: string): Promise<Record<string, unknown> | undefined> => {
    for (const place of places)
      try {
        const file = createRequire(join(place, 'package.json')).resolve(name);
        return (await import(pathToFileURL(file).href)) as Record<string, unknown>;
      } catch {
        // Not installed there.
      }
    return undefined;
  };
  const postgres = (await load('postgres'))?.['default'] as
    | ((
        address: string,
        options: object,
      ) => {
        unsafe: Run;
        end: () => Promise<void>;
      })
    | undefined;
  if (postgres !== undefined) {
    const sql = postgres(address, { max: 1, onnotice: () => undefined, prepare: false });
    return { close: () => sql.end(), run: (text, params = []) => sql.unsafe(text, params) };
  }
  const pg = (await load('pg'))?.['default'] as
    | {
        Client: new (options: object) => {
          connect: () => Promise<void>;
          query: (text: string, params: readonly unknown[]) => Promise<{ rows: SavedRow[] }>;
          end: () => Promise<void>;
        };
      }
    | undefined;
  if (pg === undefined)
    throw new Error(
      `Saved tests need the "postgres" or "pg" package. It was not found from ${[...new Set(places)].join(', ')}. Install it next to replayground.config, or next to the test.`,
    );
  const client = new pg.Client({ connectionString: address });
  await client.connect();
  return {
    close: () => client.end(),
    run: async (text, params = []) => (await client.query(text, params)).rows,
  };
}

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

export async function openDatabase(
  address: string,
  places: readonly string[] = [process.cwd()],
): Promise<Database> {
  const name = decodeURIComponent(new URL(address).pathname.slice(1));
  // This empties tables. A wrong address must never cost anyone their data.
  if (!/(?:^|[_-])test(?:$|[_-])/iu.test(name))
    throw new Error(
      `Saved tests empty the tables they use, so they only run on a database with the word "test" in its name, such as "myapp_test". This one is called "${name}".`,
    );
  const { close, run } = await connect(address, places);

  const add = async (table: string, rows: readonly SavedRow[]): Promise<void> => {
    const target = quoteTable(table);
    const columns = await run(
      `select attname as name, pg_get_serial_sequence($1::text, attname) as sequence
       from pg_attribute
       where attrelid = $1::text::regclass and attnum > 0 and not attisdropped and attgenerated = ''`,
      [target],
    );
    const saved = new Set(rows.flatMap((row) => Object.keys(row)));
    // A column added after the test was saved keeps its default.
    const known = columns.filter((column) => saved.has(String(column['name'])));
    if (known.length === 0) return;
    const names = known.map((column) => quote(String(column['name']))).join(', ');
    let hidden = 0;
    // Masked values still have to be different where the table wants them to be.
    const text = JSON.stringify(rows, (_, value: unknown) =>
      value === '[masked]' ? `[masked] ${(hidden += 1)}` : value,
    );
    await run(
      `insert into ${target} (${names}) overriding system value
       select ${names} from jsonb_populate_recordset(null::${target}, $1::text::jsonb)`,
      [text],
    );
    for (const column of known) {
      if (typeof column['sequence'] !== 'string') continue;
      // New rows must not take the ids of the saved ones.
      await run(
        `select setval($1::text::regclass, (select coalesce(max(${quote(String(column['name']))}), 0) + 1 from ${target}), false)`,
        [column['sequence']],
      );
    }
  };

  return {
    close,
    async fill(rows) {
      const tables = Object.keys(rows);
      await run('begin');
      try {
        await run(`truncate ${tables.map(quoteTable).join(', ')} restart identity cascade`);
        await run('savepoint checks');
        // Only an owner of the server may skip checks. Without it, the order of tables has to do.
        await run('set local session_replication_role = replica').catch(() =>
          run('rollback to savepoint checks'),
        );
        for (const table of tables) await add(table, rows[table] ?? []);
        await run('commit');
      } catch (error) {
        await run('rollback').catch(() => undefined);
        throw new Error(
          `The saved rows could not be put into "${name}". Has it got the latest migrations?`,
          { cause: error },
        );
      }
    },
  };
}
