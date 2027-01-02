// MySQL and Redis in one small app. Each route returns what the app itself observed.
import { createServer } from 'node:http';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import mysql from 'mysql2';
import pg from 'pg';
import { createClient } from 'redis';

const mysqlUrl = process.env['TEST_MYSQL_URL'] ?? 'mysql://test:test@127.0.0.1:53306/test';
const redisUrl = process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:56380';
const prefix = process.env['TEST_PREFIX'] ?? 'stores';
const key = (name: string): string => `${prefix}-app:${name}`;

// A server that has just started knows no password yet, and the driver then asks for its key.
const local = { allowPublicKeyRetrieval: true, uri: mysqlUrl };
const pool = mysql.createPool({ ...local, connectionLimit: 2, namedPlaceholders: true });
const narrow = mysql.createPool({ ...local, connectionLimit: 1 });
const narrowPg = new pg.Pool({
  connectionString: process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test',
  max: 1,
});
const db = pool.promise();
// BullMQ gets the connection that the app uses too.
const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
const queue = new Queue('stores', { connection: redis, prefix });
const node = createClient({ url: redisUrl });
node.on('error', () => undefined);

const message = (error: unknown): string =>
  `${(error as Error).name}: ${(error as Error).message} ${(error as { code?: string }).code ?? ''}`;
const attempt = async (work: () => unknown): Promise<unknown> => {
  try {
    return await work();
  } catch (error) {
    return message(error);
  }
};
let unhandled: string[] = [];
process.on('unhandledRejection', (error) => unhandled.push(`rejection ${message(error)}`));
process.on('uncaughtException', (error) => unhandled.push(`exception ${message(error)}`));
const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const routes: Record<string, (query: URLSearchParams) => unknown> = {
  '/mysql': async () => {
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();
      const [added] = await connection.query('insert into `notes` set ?', [
        { body: 'from object' },
      ]);
      await connection.rollback();
      return [
        (await db.query('select ? as one, ? as two', [1, 'two']))[0],
        (await db.execute('select ? as three', ['3']))[0],
        (await db.query('select :a as named', { a: 'n' }))[0],
        (await db.query({ sql: 'select 4 as four, 5 as five', rowsAsArray: true }))[0],
        (added as { affectedRows: number }).affectedRows,
        await attempt(() => db.query('select * from missing')),
        await attempt(() => db.execute('select * from missing_too')),
        await attempt(() => db.execute('select ?', [undefined])),
        await new Promise((resolve) =>
          pool.query('select 6 as six', (error: unknown, rows: unknown, fields: unknown[]) =>
            resolve([error, rows, fields.length]),
          ),
        ),
        await new Promise((resolve) =>
          pool.execute('select 7 as seven', (error: unknown, rows: unknown) =>
            resolve([error, rows]),
          ),
        ),
        await new Promise((resolve) => {
          const rows: unknown[] = [];
          pool
            .query('select 8 as eight union all select 9')
            .on('result', (row: unknown) => rows.push(row))
            .on('end', () => resolve(rows));
        }),
        await new Promise((resolve) =>
          pool.query('select * from missing_event').on('error', (error) => resolve(message(error))),
        ),
      ];
    } finally {
      connection.release();
    }
  },
  '/mysql-order': async () => {
    const order: string[] = [];
    const connection = await db.getConnection();
    await Promise.all([
      connection.query('select 1').then(() => order.push('one')),
      connection.execute('select 2').then(() => order.push('two')),
      connection.query('select broken from').catch(() => order.push('three')),
      connection.query('select 4').then(() => order.push('four')),
    ]);
    connection.release();
    return order;
  },
  '/mysql-unhandled': async () => {
    unhandled = [];
    void db.query('select * from missing_a');
    void db.execute('select * from missing_b');
    pool.query('select * from missing_c');
    await later(300);
    return unhandled.toSorted();
  },
  '/mysql-secrets': async () => {
    await db.query('insert into people (email, password) values ?', [
      [
        ['a@test.dev', 'plain-secret-1'],
        ['b@test.dev', 'plain-secret-2'],
      ],
    ]);
    await db.query("insert into people (email, password) values ('c@test.dev', 'plain-secret-3')");
    await db.query('insert into people set ?', [
      { email: 'd@test.dev', password: 'plain-secret-4' },
    ]);
    await db.execute('select 1 from people where `password` = ? and email = ?', [
      'plain-secret-5',
      'a@test.dev',
    ]);
    await db.query('select 1 from people where `password` in ("plain-secret-6", "plain-secret-7")');
    await db.query('select 1 from people where password = :password', {
      password: 'plain-secret-8',
    });
    return 'done';
  },
  // More work than connections, so most of it waits for someone else to finish.
  '/crowded': async (query) => {
    const name = query.get('name');
    await Promise.all([
      narrow.promise().query('select ? as name, sleep(0.02)', [name]),
      narrowPg.query('select $1::text as name, pg_sleep(0.02)', [name]),
    ]);
    await Promise.all([
      narrow.promise().execute('select ? as again', [name]),
      narrowPg.query('select $1::text as again', [name]),
    ]);
    return name;
  },
  '/redis': async () => {
    redis.defineCommand('double', { lua: 'return ARGV[1] * 2', numberOfKeys: 1 });
    return [
      await redis.set(key('name'), 'Dana', 'EX', 60),
      await redis.get(key('name')),
      await redis.getBuffer(key('name')),
      await redis.get(key('nothing')),
      await redis.hset(key('hash'), { email: 'a@test.dev', role: 'admin' }),
      await redis.hgetall(key('hash')),
      await attempt(() => redis.incr(key('name'))),
      await new Promise((resolve) =>
        redis.get(key('name'), (error, value) => resolve([error ?? null, value])),
      ),
      await redis.pipeline().set(key('a'), 1).incr(key('a')).lpush(key('name'), 'x').exec(),
      await redis.multi().set(key('b'), 1).incr(key('b')).exec(),
      await (redis as unknown as { double(...args: unknown[]): unknown }).double(key('c'), 21),
      await redis.del(key('hash'), key('a'), key('b')),
    ].map((value) => (value instanceof Buffer ? value.toString() : value));
  },
  '/less-usual': async () => [
    (await redis.scan(0, 'MATCH', key('scan*')))[1],
    await node.sendCommand(['SET', key('raw'), 'x']),
    await node.sendCommand(['GET', key('raw')]),
    (await db.query('select ? + 1 as two', [1]))[0],
  ],
  '/redis-order': async () => {
    const order: string[] = [];
    // The two clients have connections of their own, and either may reach Redis first.
    await redis.set(key('o'), 'x');
    await Promise.all([
      redis.set(key('o'), 'x').then(() => order.push('set')),
      redis.incr(key('o')).catch(() => order.push('incr')),
      redis.get(key('o')).then(() => order.push('get')),
      node.get(key('o')).then(() => order.push('node get')),
      node.incr(key('o')).catch(() => order.push('node incr')),
    ]);
    return [
      order.filter((name) => name.startsWith('node')),
      order.filter((name) => !name.startsWith('node')),
    ];
  },
  '/redis-unhandled': async () => {
    unhandled = [];
    await redis.set(key('u'), 'x');
    void redis.incr(key('u'));
    void node.incr(key('u'));
    void node.sendCommand(['INCR', key('u')]);
    void node.multi().incr(key('u')).exec();
    void redis.pipeline().incr(key('u')).exec();
    await later(200);
    return unhandled.toSorted();
  },
  '/node-redis': async () => [
    await node.set(key('n'), 'Noa', { EX: 60 }),
    await node.get(key('n')),
    await node.hSet(key('nh'), { email: 'a@test.dev' }),
    await node.hGetAll(key('nh')),
    await attempt(() => node.incr(key('n'))),
    await node.multi().set(key('m'), '1').incr(key('m')).exec(),
    await node.del([key('nh'), key('m')]),
  ],
  '/shared': async () => {
    const jobs = await queue.addBulk([
      { data: {}, name: 'one' },
      { data: {}, name: 'two' },
    ]);
    const counts = await queue.getJobCounts('waiting', 'prioritized');
    await redis.set(key('own'), 'app');
    await redis.multi().get(key('own')).exec();
    await queue.obliterate({ force: true });
    return [jobs.length, counts];
  },
  '/redis-secrets': async () => {
    await redis.set('session:plain-secret-a1', '{"user":1,"token":"plain-secret-a2"}', 'EX', 60);
    await redis.get('session:plain-secret-a1');
    await redis.set('otp:dana', 'plain-secret-a3', 'EX', 60);
    await redis.get('otp:dana');
    await redis.hset(key('user'), { email: 'a@test.dev', password: 'plain-secret-a4' });
    await redis.hgetall(key('user'));
    await redis.hget(key('user'), 'password');
    await node.set('reset-token:5', 'plain-secret-a5', { EX: 60 });
    await node.hGetAll(key('user'));
    await redis.mset(key('plain'), 'fine', 'session:9', 'plain-secret-a6');
    await redis.del('session:plain-secret-a1', 'otp:dana', key('user'), 'session:9');
    return 'done';
  },
};

await db.query('create table if not exists notes (id int primary key auto_increment, body text)');
await db.query('create table if not exists people (email text, password text)');
await node.connect();
await queue.waitUntilReady();
const server = createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url ?? '/', 'http://localhost');
  try {
    response.end(JSON.stringify((await routes[pathname]?.(searchParams)) ?? null));
  } catch (error) {
    response.statusCode = 500;
    response.end(message(error));
  }
});
server.listen(0, '127.0.0.1', () =>
  process.stdout.write(`ready ${(server.address() as { port: number }).port}\n`),
);
