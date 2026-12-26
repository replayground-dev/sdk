// A worker that `--watch` restarts. On its way up it only asks the database whether it is there.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Worker } from 'bullmq';

const redis = new URL(process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:56380');
const name = process.env['QUEUE_NAME'] ?? 'restart';
const url = process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test';
type Run = (sql: string, params?: unknown[]) => Promise<unknown>;

const drivers: Record<string, () => Promise<Run>> = {
  async mysql2() {
    const { default: mysql } = await import('mysql2/promise');
    const uri = process.env['TEST_MYSQL_URL'] ?? 'mysql://test:test@127.0.0.1:53306/test';
    const pool = mysql.createPool({ allowPublicKeyRetrieval: true, connectionLimit: 1, uri });
    return (sql, params) => pool.query(sql.replaceAll(/\$\d/gu, '?'), params);
  },
  async pg() {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ application_name: name, connectionString: url, max: 1 });
    return (sql, params) => pool.query(sql, params);
  },
  async postgres() {
    const { default: postgres } = await import('postgres');
    const sql = postgres(url, { connection: { application_name: name }, max: 1 });
    return async (text, params) => sql.unsafe(text, params as never[]);
  },
};
const run = await drivers[process.env['DRIVER'] ?? 'postgres']?.();
if (run === undefined) throw new Error('Unknown driver');
if (process.env['QUIET'] !== '1') await run('select 1');

new Worker(
  name,
  async () => {
    await run('select body from restarted where id = $1', [1]);
    if (process.env['BROKEN'] === '1') throw new Error('Not yet');
    await run('update restarted set body = $1 where id = $2', ['changed', 1]);
  },
  { connection: { host: redis.hostname, port: Number(redis.port) } },
);
const server = createServer((_, response) => response.end('ok')).listen(0, '127.0.0.1', () =>
  console.log(`ready ${(server.address() as AddressInfo).port}`),
);
