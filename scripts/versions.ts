// Runs the capture tests against the oldest and the newest supported version of each library.
// Each one gets a copy of this repository in a temporary folder, so nothing here changes.
// `node scripts/versions.ts` runs all of them, `node scripts/versions.ts pg ioredis@5.4.0` only
// those.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

interface Case {
  readonly version: string;
  /** Other libraries that this version needs at another version than the one used here. */
  readonly together?: Readonly<Record<string, string>>;
}
interface Library {
  readonly tests: readonly string[];
  readonly oldest: Case;
  readonly newest: Case;
}

const CAPTURE = 'packages/sdk/test/capture.test.ts';
const STORES = 'packages/sdk/test/stores.test.ts';
const WORKER = 'packages/sdk/test/worker.test.ts';
const RESERVE = 'packages/sdk/test/reserve.test.ts';
const PRISMA = 'packages/prisma/test/prisma.test.ts';
const LIBRARIES: Readonly<Record<string, Library>> = {
  postgres: {
    newest: { version: '4.3.0' },
    oldest: { version: '3.0.0' },
    tests: [CAPTURE, RESERVE],
  },
  pg: { newest: { version: '8.23.1' }, oldest: { version: '8.0.3' }, tests: [CAPTURE, STORES] },
  // In 3.0, a failed query that nobody listens to keeps its pooled connection for good, so the
  // test app itself stops. The SDK has no part in that.
  mysql2: { newest: { version: '3.27.0' }, oldest: { version: '3.6.0' }, tests: [STORES] },
  ioredis: {
    newest: { version: '6.2.0' },
    oldest: { together: { bullmq: '5.0.0' }, version: '5.0.0' },
    tests: [STORES],
  },
  redis: { newest: { version: '6.4.0' }, oldest: { version: '5.0.0' }, tests: [STORES] },
  // Before 5.4, a job that is tried again by hand waits until its worker looks again.
  bullmq: {
    newest: { version: '6.9.1' },
    oldest: { together: { ioredis: '5.4.1' }, version: '5.4.0' },
    tests: [CAPTURE, STORES, WORKER],
  },
  nodemailer: { newest: { version: '11.1.0' }, oldest: { version: '6.0.0' }, tests: [CAPTURE] },
  prisma: { newest: { version: '7.10.1' }, oldest: { version: '7.0.0' }, tests: [PRISMA] },
};
/** Not needed to run the capture tests, and slow to install. */
const LEFT_OUT = [
  'vitest',
  'oxfmt',
  'oxlint',
  'tsx',
  'typescript',
  '@replayground/test',
  '@nestjs/bullmq',
  '@nestjs/common',
  '@nestjs/core',
  '@nestjs/platform-express',
  'express4',
  'express5',
  'reflect-metadata',
  'rxjs',
];

type Manifest = { devDependencies: Record<string, string> } & Record<string, unknown>;
const root = fileURLToPath(new URL('..', import.meta.url));

function edit(file: string, change: (dependencies: Record<string, string>) => void): void {
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as Manifest;
  change(manifest.devDependencies);
  writeFileSync(file, JSON.stringify(manifest, null, 2));
}
function run(name: string, { tests }: Library, { together = {}, version }: Case): string {
  const folder = mkdtempSync(join(tmpdir(), 'replayground-versions-'));
  try {
    const parts = ['package.json', 'tsconfig.base.json', 'packages/sdk', 'packages/protocol'];
    if (name === 'prisma') parts.push('packages/prisma');
    for (const part of parts)
      cpSync(join(root, part), join(folder, part), {
        filter: (path) => !/[\\/](?:node_modules|generated)$/u.test(path),
        recursive: true,
      });
    writeFileSync(join(folder, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
    edit(join(folder, 'package.json'), (dependencies) => {
      for (const each of LEFT_OUT) delete dependencies[each];
      if (name === 'prisma') return;
      delete dependencies['@replayground/prisma'];
      Object.assign(dependencies, together, { [name]: version });
    });
    if (name === 'prisma')
      edit(join(folder, 'packages/prisma/package.json'), (dependencies) => {
        for (const each of Object.keys(dependencies)) dependencies[each] = version;
      });
    const options = { cwd: folder, encoding: 'utf8', timeout: 240_000 } as const;
    const install = spawnSync('pnpm', ['install', '--ignore-scripts', '--no-lockfile'], options);
    if (install.status !== 0) return `not installed\n${install.stdout}${install.stderr}`;
    const { status, stdout } = spawnSync(
      process.execPath,
      ['--test', '--test-timeout=40000', '--test-reporter=tap', ...tests],
      options,
    );
    const count = (what: string): string =>
      new RegExp(`^# ${what} (\\d+)`, 'mu').exec(stdout)?.[1] ?? '?';
    if (status === 0) return `passed, ${count('pass')} tests`;
    return `FAILED, ${count('fail')} of ${count('tests')} tests\n${stdout
      .split('\n')
      .filter(
        (line, index, lines) =>
          /^not ok|error: |^\s+[+-] /u.test(line) || lines[index - 1]?.includes('error: |-'),
      )
      .slice(0, 40)
      .join('\n')}`;
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
}

function report(what: string, result: string): void {
  console.log(`${what}: ${result}`);
  if (!result.startsWith('passed')) process.exitCode = 1;
}
const chosen = process.argv.slice(2);
for (const [name, library] of Object.entries(LIBRARIES)) {
  const asked = chosen.find((each) => each.split('@')[0] === name);
  if (chosen.length > 0 && asked === undefined) continue;
  const version = asked?.split('@')[1];
  if (version !== undefined) {
    const { together } = library.oldest;
    const one = together === undefined ? { version } : { together, version };
    report(`${name} ${version}`, run(name, library, one));
    continue;
  }
  for (const age of ['oldest', 'newest'] as const) {
    report(`${name} ${library[age].version} (${age})`, run(name, library, library[age]));
  }
}
