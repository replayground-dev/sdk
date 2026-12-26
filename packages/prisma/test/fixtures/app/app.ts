import { createServer } from 'node:http';
import { PrismaPg } from '@prisma/adapter-pg';
import { watchPrisma } from '@replayground/prisma';
import { PrismaClient } from '../../generated/client.ts';

const connectionString =
  process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test';
const client = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
const db = watchPrisma(client);

const message = (error: unknown): string =>
  `${(error as Error).name} ${(error as { code?: string }).code ?? ''}`;
const attempt = async (work: () => unknown): Promise<unknown> => {
  try {
    return await work();
  } catch (error) {
    return message(error);
  }
};
let unhandled: string[] = [];
process.on('unhandledRejection', (error) => unhandled.push(message(error)));

const routes: Record<string, () => unknown> = {
  '/same': () => db === client,
  '/members': async () => {
    await db.note.deleteMany();
    await db.member.deleteMany();
    const dana = await db.member.create({
      data: {
        email: 'dana@acme.test',
        notes: { create: [{ body: 'one' }] },
        password: 'plain-secret-1',
        visits: 12n,
      },
      include: { notes: true },
    });
    return [
      dana.email,
      dana.notes.length,
      dana.visits,
      await db.member.count(),
      await db.member.findFirst({ select: { email: true }, where: { visits: { gt: 5n } } }),
      await db.member.findUnique({ where: { email: 'nobody' } }),
      await attempt(() => db.member.create({ data: { email: 'dana@acme.test' } })),
      (
        await db.$transaction([
          db.member.update({ data: { visits: 13n }, where: { email: 'dana@acme.test' } }),
          db.note.findMany({ select: { body: true } }),
        ])
      )[1],
      await attempt(() =>
        db.$transaction(async (tx) => {
          await tx.member.create({ data: { email: 'noa@acme.test' } });
          throw new RangeError('Undo');
        }),
      ),
      await db.member.count(),
      await db.$queryRaw`select 1 as one`,
    ];
  },
  '/order': async () => {
    const order: string[] = [];
    // Prisma starts a query when it is awaited, not when it is made.
    const lazy = db.member.count();
    await db.member.count().then(() => order.push('first'));
    await lazy.then(() => order.push('lazy'));
    return order;
  },
  '/unhandled': async () => {
    unhandled = [];
    void db.member.create({ data: { email: 'dana@acme.test' } }).then(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));
    return unhandled;
  },
};
await client.$executeRawUnsafe(
  'create table if not exists prisma_members (id serial primary key, email text unique not null, password text, visits bigint not null default 0)',
);
await client.$executeRawUnsafe(
  'create table if not exists prisma_notes (id serial primary key, body text not null, "memberId" int not null references prisma_members)',
);
const server = createServer(async (request, response) => {
  try {
    const result = await routes[request.url ?? '']?.();
    response.end(
      JSON.stringify(result ?? null, (_, value: unknown) =>
        typeof value === 'bigint' ? String(value) : value,
      ),
    );
  } catch (error) {
    response.statusCode = 500;
    response.end(String(error));
  }
}).listen(0, '127.0.0.1', () =>
  process.stdout.write(`ready ${(server.address() as { port: number }).port}\n`),
);
