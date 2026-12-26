// A Nest app with a queue. It does work of its own while it starts.
import 'reflect-metadata';
import { BullModule, Processor, WorkerHost } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import type { Job } from 'bullmq';
import pg from 'pg';

export const pool = new pg.Pool({ connectionString: process.env['APP_DATABASE_URL'] });

export class EmailProcessor extends WorkerHost {
  async process(job: Job<{ inviteId: number }>): Promise<void> {
    await pool.query('insert into apps.sent (invite_id) values ($1)', [job.data.inviteId]);
  }
}
// Decorators, written the way TypeScript compiles them.
Processor('email', {})(EmailProcessor);

export class AppModule {
  async onModuleInit(): Promise<void> {
    await pool.query("insert into apps.teams (name) values ('made at startup')");
  }
}
Module({
  imports: [
    BullModule.forRoot({
      connection: { url: process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:56380' },
      prefix: process.env['QUEUE_PREFIX'] ?? 'bull',
    }),
    BullModule.registerQueue({ name: 'email' }),
  ],
  providers: [EmailProcessor],
})(AppModule);
