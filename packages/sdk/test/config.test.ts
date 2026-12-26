import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { FakeServer, startApp, until } from './helpers.ts';

const server = new FakeServer();
let port = 0;
const folders: string[] = [];
const folder = (config?: string): string => {
  const made = mkdtempSync(join(tmpdir(), 'replayground-config-'));
  folders.push(made);
  if (config !== undefined) writeFileSync(join(made, 'replayground.config.ts'), config);
  return made;
};
before(async () => void (port = await server.listen()));
after(() => {
  server.close();
  for (const each of folders) rmSync(each, { force: true, recursive: true });
});

test('reads the config next to the app before the one of the workspace', async () => {
  const root = folder("export default { name: 'root' };");
  const app = await startApp('small.cjs', {
    // Types have to be removed, also by a Node that does not do that by itself.
    cwd: folder("const name: string = 'own'; export default { name };"),
    env: { REPLAYGROUND_ROOT: root },
    server: port,
  });
  try {
    await fetch(`http://127.0.0.1:${app.port}/`);
    await until(
      () => [...server.processes.values()].some(({ name }) => name === 'own'),
      'the name',
    );
  } finally {
    await app.stop();
  }
});

test('records nothing when it cannot read which fields to mask', async () => {
  const known = server.steps.size;
  const app = await startApp('small.cjs', {
    cwd: folder('export default { mask: ["nationalId" };'),
    server: port,
  });
  try {
    assert.equal((await fetch(`http://127.0.0.1:${app.port}/`)).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(server.steps.size, known);
    assert.match(app.output(), /Replayground is off, because it could not read/u);
  } finally {
    await app.stop();
  }
});

test('says what to install when the config needs a package that is not there', async () => {
  const app = await startApp('small.cjs', {
    cwd: folder("import { defineAddon } from '@replayground/sdk'; export default {};"),
    server: port,
  });
  await app.stop();
  assert.match(app.output(), /npm install --save-dev @replayground\/sdk/u);
});
