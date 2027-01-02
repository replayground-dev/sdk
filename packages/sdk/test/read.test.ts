import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StepEvent } from '@replayground/protocol';
import { packError, type PackedError } from '../dist/notes.js';
import { readNote } from '../dist/read.js';

const only: PackedError = ['Error', 'The server answered 500', '', ''];
const answered = (status: number, ...logs: readonly string[]): StepEvent | undefined =>
  readNote(
    [
      1,
      1,
      0,
      'request',
      1,
      2,
      ['GET', '/a', [], undefined, status, 1, false],
      status >= 500 ? only : undefined,
      logs.flatMap((line) => [1, 'stderr', line]),
      false,
    ],
    'p',
    0,
  );

test('takes the reason of a 500 from what the framework printed', () => {
  const next =
    '\u001b[31m⨯\u001b[39m Error [PageError]: no\nrow\n    at GET (app/api/route.js:2:35)\n  1 | x\n';
  const error = answered(500, 'hello', next, ' GET /a 500 in 3ms')?.error;
  assert.equal(error?.name, 'PageError');
  assert.equal(error.message, 'no\nrow');
  assert.ok(error.stack.endsWith(`at GET (${process.cwd()}/app/api/route.js:2:35)`), error.stack);

  const { stack = '' } = new TypeError('broke');
  assert.equal(answered(500, stack)?.error?.message, 'broke');
  assert.ok(answered(500, stack)?.error?.stack.includes(import.meta.filename));
  const pino = JSON.stringify({ err: { message: 'broke', stack, type: 'TypeError' }, level: 50 });
  assert.equal(answered(503, pino)?.error?.name, 'TypeError');
});

test('keeps the status as the reason when nothing better was printed', () => {
  for (const line of ['', 'Error: no stack', '{"err":{}}', '{"err":', '    at nowhere (a.js:1:1)'])
    assert.equal(answered(500, line)?.error?.message, 'The server answered 500', line);
  // An error that the app printed and handled is no failure.
  assert.equal(answered(200, new Error('handled').stack ?? '')?.error, undefined);
});

test('shows the object that the app printed when there is no error', () => {
  const said = (...lines: readonly string[]): string | undefined =>
    answered(500, ...lines)?.error?.message;
  const printed = "{ status: 400, detail: 'plain object' }";
  const expected = `The server answered 500, after the app printed ${printed}`;
  assert.equal(said(`${printed}\n`, ' GET /a 500 in 3ms'), expected);
  assert.equal(said(`\u001b[31m\u2a2f\u001b[39m ${printed}\n`), expected);
  assert.match(said('HttpFailure {\n  status: 400\n}\n') ?? '', /printed HttpFailure \{/u);
  assert.equal(said(new Error('broke').stack ?? '', printed), 'broke');
  assert.equal(said('{"level":30,"msg":"started"}'), 'The server answered 500');
  assert.doesNotMatch(
    said("{ password: 'hunter2', token: 'abc123secret' }") ?? '',
    /hunter2|abc123/u,
  );
});

test('hides secrets in a printed reason', () => {
  const line = 'Error: password=hunter2 is wrong\n    at a (/a.js:1:1)';
  assert.doesNotMatch(JSON.stringify(answered(500, line)), /hunter2/u);
});

test('describes what was thrown when it is not an error', () => {
  assert.equal(packError(undefined)[1], 'The app threw undefined');
  assert.equal(packError('')[1], 'The app threw an empty text');
  assert.match(packError({ status: 400 })[1], /status: 400/u);
  assert.equal(packError(new Error(''))[1], '');
  assert.equal(packError('text')[1], 'text');
});

test('hides a token that only the cut made look harmless, and code in any language', () => {
  const token = `eyJ${'a'.repeat(900)}.eyJ${'b'.repeat(300)}.sig`;
  const line = `{ status: 400, note: '${'x'.repeat(60)} ${token}' }`;
  assert.doesNotMatch(answered(500, line)?.error?.message ?? '', /eyJ/u);
  const code = { code: 'API_TOKEN=s3cr3t.value9', language: 'env', type: 'code' };
  const step = readNote(
    [1, 1, 0, 'custom', 1, 2, ['a', '', 'web', , , [code]], undefined, undefined, false],
    'p',
    0,
  );
  assert.doesNotMatch(JSON.stringify(step), /s3cr3t/u);
});

test('shows an address in the letters of the person, and names binary data', () => {
  const read = (url: string, body?: Uint8Array): StepEvent | undefined =>
    readNote(
      [
        1,
        1,
        0,
        'request',
        1,
        2,
        ['POST', url, [], body, 200, 1, false],
        undefined,
        undefined,
        false,
      ],
      'p',
      0,
    );
  assert.equal(read('/%D7%A9%D7%9C?a=%20')?.title, 'POST /\u05e9\u05dc');
  assert.equal(read('/%E0%A4%A')?.title, 'POST /%E0%A4%A');
  // Marks that turn the text around, and line ends, could make one address look like another.
  assert.equal(read('/a%E2%80%AEb%0Ac%2Fd')?.title, 'POST /a%E2%80%AEb%0Ac%2Fd');
  assert.equal(read('/a', new Uint8Array(3000))?.payload, 'Binary data');
  assert.equal(read('/a', new TextEncoder().encode('caf\u00e9'))?.payload, 'caf\u00e9');
});
