// An app that never closes anything, and whose driver is the same file that fills the rows.
import { createServer } from 'node:http';
import pg from 'pg';

export const pool = new pg.Pool({
  connectionString: process.env['APP_DATABASE_URL'],
  idleTimeoutMillis: 0,
});
setInterval(() => undefined, 1000);
const again = (): void => void setTimeout(again, 200);
again();
createServer().listen(0, '127.0.0.1');

export async function sendInvite({ data }: { data: { inviteId: number } }): Promise<void> {
  if (process.env['BROKEN'] === '1') throw new Error('No template named invite');
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('insert into apps.sent (invite_id) values ($1)', [data.inviteId]);
    await client.query('commit');
  } finally {
    client.release();
  }
}
