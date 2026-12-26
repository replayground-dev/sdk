import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import { FakeServer, startApp, until, writeAccessKey } from './helpers.ts';

const SEAL = new URL('../dist/seal.js', import.meta.url).href;
const folder = mkdtempSync(join(tmpdir(), 'replayground-seal-'));
const home = join(folder, 'chosen');
process.env['REPLAYGROUND_HOME'] = home;
const { seal, unseal } = await import('../dist/seal.js');
after(() => rmSync(folder, { recursive: true }));

test('keeps the key in REPLAYGROUND_HOME, readable by its owner only', () => {
  assert.deepEqual(unseal(seal({ cookie: 'x' })), { cookie: 'x' });
  assert.deepEqual(readdirSync(home), ['key']);
  if (process.platform !== 'win32') {
    assert.equal(statSync(home).mode & 0o077, 0);
    assert.equal(statSync(join(home, 'key')).mode & 0o077, 0);
  }
});

test('refuses sealed text that was changed or cut', () => {
  const bytes = Buffer.from(seal({ cookie: 'x' }), 'base64');
  const changed = Buffer.from(bytes);
  changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 1;
  for (const wrong of [changed, bytes.subarray(0, 16), bytes.subarray(0, 20), Buffer.alloc(0)])
    assert.throws(() => unseal(wrong.toString('base64')));
});

test('an app without a name uses its folder, and keeps its key where it was told to', async () => {
  const server = new FakeServer();
  const own = join(folder, 'app');
  mkdirSync(own);
  writeAccessKey(own);
  const app = await startApp('small.cjs', {
    env: { REPLAYGROUND_HOME: own, REPLAYGROUND_NAME: undefined, REPLAYGROUND_ROOT: undefined },
    server: await server.listen(),
  });
  try {
    await until(() => server.connected, 'the SDK to connect');
    await fetch(`http://127.0.0.1:${app.port}/`);
    await until(() => server.all('request')[0]?.sealed, 'a sealed request');
    const [info] = server.processes.values();
    assert.equal(info?.name, process.cwd().split(/[\\/]/u).at(-1));
    assert.equal(info?.root, process.cwd());
    assert.deepEqual(readdirSync(own), ['access-key', 'key']);
  } finally {
    await app.stop();
    server.close();
  }
});

test('processes that start together agree on one key', async () => {
  const env = { ...process.env, REPLAYGROUND_HOME: join(folder, 'together') };
  const run = (code: string, ...args: string[]): Promise<{ stdout: string }> =>
    promisify(execFile)(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { seal, unseal } = await import(${JSON.stringify(SEAL)}); ${code}`,
        ...args,
      ],
      { env },
    );
  const sealed = await Promise.all(
    Array.from({ length: 4 }, () => run("process.stdout.write(seal('same'))")),
  );
  const { stdout } = await run(
    'process.stdout.write(process.argv.slice(1).map(unseal).join())',
    ...sealed.map((each) => each.stdout),
  );
  assert.equal(stdout, 'same,same,same,same');
  assert.deepEqual(readdirSync(env.REPLAYGROUND_HOME), ['key']);
});
