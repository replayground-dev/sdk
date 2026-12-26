import { test } from 'node:test';
import { begin, isRecording, succeed } from '../dist/notes.js';
import { FakeServer, home, until } from './helpers.ts';

test('a step that cannot be read does not cost the steps around it', async (t) => {
  const server = new FakeServer();
  t.after(() => server.close());
  process.env['REPLAYGROUND_HOME'] = home;
  process.env['REPLAYGROUND_PORT'] = String(await server.listen());
  const request = (path: string, status = 200) => ['GET', path, [], undefined, status, 1, false];
  succeed(begin('request', {}, () => request('/before'), true));
  await until(() => server.connected && isRecording(), 'the SDK to connect');
  succeed(
    begin(
      'request',
      {},
      () => {
        throw new Error('unreadable');
      },
      true,
    ),
  );
  succeed(begin('request', {}, () => request('/after'), true));
  await until(() => server.all('request').length === 2, 'both readable steps');
  await until(() => server.dropped === 1, 'the unreadable step to be counted');
});
