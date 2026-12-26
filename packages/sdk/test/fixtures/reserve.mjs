// Works the way the postgres.js dialect of Kysely does: every query has a connection of its own.
import { createRequire } from 'node:module';
import { createServer } from 'node:http';

// Version 4 only has ES modules, so `require` gives its exports as an object.
const library =
  process.env.FORMAT === 'cjs'
    ? createRequire(import.meta.url)('postgres')
    : await import('postgres');
const postgres = library.default ?? library;
const url = process.env.TEST_DATABASE_URL ?? 'postgres://test:test@127.0.0.1:55433/test';
const sql = postgres(url, { max: 1, onnotice: () => undefined });
if (process.env.OTHER === '1') postgres('postgres://a:b@127.0.0.1:1/other');
const work = {
  async '/begin'() {
    return sql.begin(async (tx) => tx.unsafe('select id from reserved_notes where id = $1', [1]));
  },
  async '/reserve'() {
    const own = await sql.reserve();
    try {
      return await own.unsafe('select id from reserved_notes where id = $1', [1]);
    } finally {
      own.release();
    }
  },
};
createServer((request, response) => {
  work[request.url]().then(
    (rows) => response.end(JSON.stringify(rows)),
    (error) => response.writeHead(500).end(String(error)),
  );
}).listen(0, '127.0.0.1', function () {
  console.log(`ready ${this.address().port}`);
});
