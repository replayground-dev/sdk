const { createServer } = require('node:http');
const postgres = require('postgres');
const { Pool } = require('pg');
const url = process.env.TEST_DATABASE_URL ?? 'postgres://test:test@127.0.0.1:55433/test';
const sql = postgres(url, { max: 1 });
const pool = new Pool({ connectionString: url, max: 1 });
const server = createServer(async (_, response) => {
  await sql`select 1 as one`;
  await pool.query('select 2 as two');
  response.end('ok');
}).listen(0, '127.0.0.1', () => console.log(`ready ${server.address().port}`));
