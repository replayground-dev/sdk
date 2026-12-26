import http from 'node:http';
import { Job } from 'bullmq';
import nodemailer from 'nodemailer';
import postgres from 'postgres';

const sql = postgres(process.env['APP_DATABASE_URL'] ?? '', {
  max: 1,
  onnotice: () => undefined,
  idle_timeout: 1,
});
const mail = nodemailer.createTransport({ host: '127.0.0.1', port: 1 });

export async function sendInvite({ data }: { data: { inviteId: number } }): Promise<void> {
  if (process.env['BROKEN'] === '1') throw new Error('No template named invite');
  const [invite] = await sql`
    select i.id, i.email, t.name from kept.invites i join kept.teams t on t.id = i.team_id where i.id = ${data.inviteId}`;
  await fetch('https://api.pay.test/v1/seats', { method: 'POST', body: '{}' });
  await new Promise((resolve, reject) =>
    http
      .get('http://api.names.test/check?x=1', (response) => response.resume().on('end', resolve))
      .on('error', reject),
  );
  await sql`insert into kept.sent (invite_id) values (${data.inviteId})`;
  if (process.env['BROKEN'] === '2') return;
  await mail.sendMail({ to: invite?.['email'], subject: `Join ${invite?.['name']}`, text: 'Hi' });
  await Job.create({ name: 'audit', opts: {}, toKey: String } as never, 'write-audit', { id: 1 });
}
