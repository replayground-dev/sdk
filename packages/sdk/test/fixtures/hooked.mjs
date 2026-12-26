import { createServer } from 'node:http';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import nodemailer from 'nodemailer';
import pg from 'pg';
import postgres from 'postgres';

const url = process.env.TEST_DATABASE_URL ?? 'postgres://test:test@127.0.0.1:55433/test';
const redis = new URL(process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56380');
const connection = { host: redis.hostname, port: Number(redis.port) };
const prefix = `hooked${process.pid}`;
const sql = postgres(url, { max: 1 });
const pool = new pg.Pool({ connectionString: url, max: 1 });
const mail = nodemailer.createTransport({ jsonTransport: true });
const store = new Redis({ ...connection, maxRetriesPerRequest: null });
const queue = new Queue('hooked', { connection, prefix });
new Worker('hooked', async () => 'done', { connection, prefix });
const server = createServer(async (_, response) => {
  await sql`select 1 as one`;
  await pool.query('select 2 as two');
  await store.get('nothing');
  await mail.sendMail({ from: 'a@test.dev', subject: 'Hello', text: 'Hi', to: 'b@test.dev' });
  await queue.add('greet', {});
  response.end('ok');
}).listen(0, '127.0.0.1', () => console.log(`ready ${server.address().port}`));
