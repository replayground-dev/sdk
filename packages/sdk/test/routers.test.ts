import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeServer, startApp, until } from './helpers.ts';

for (const [title, file, path, env] of [
  ['Express 4', 'express.mjs', '/v1/auth/login?next=%2Fhome', { EXPRESS: 'express4' }],
  ['Express 5', 'express.mjs', '/v1/auth/login?next=%2Fhome', { EXPRESS: 'express5' }],
  ['NestJS', 'nest.mjs', '/v1/users/auth/login', {}],
] as const)
  test(`records and replays the whole address with routers of ${title}`, async () => {
    const server = new FakeServer();
    const app = await startApp(file, { env, server: await server.listen() }).catch(
      (error: unknown) => {
        server.close();
        throw error;
      },
    );
    try {
      const { status } = await fetch(`http://127.0.0.1:${app.port}${path}`, {
        body: '{"email":"dana@acme.test"}',
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });
      assert.ok(status < 300);
      const request = await until(() => server.all('request')[0], 'the request');
      assert.equal(request.url, path);
      assert.equal(request.title, `POST ${path.split('?')[0]}`);
      server.send({
        command: { commandId: 'r1', kind: 'request', sealed: request.sealed ?? '' },
        type: 'replay',
      });
      const again = await until(
        () => server.all('request').find(({ replayId }) => replayId === 'r1'),
        'the replay',
      );
      assert.deepEqual([again.url, again.statusCode], [path, status]);
    } finally {
      await app.stop();
      server.close();
    }
  });
