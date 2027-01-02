import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import type { HiddenError, ReadQuery, SavedRows, StepEvent } from '@replayground/protocol';
import postgres from 'postgres';
import { FakeServer, startApp, until, untilAsync, type App } from './helpers.ts';

const server = new FakeServer();
let app: App;
let plain: App;
const call = (path: string, init?: RequestInit, to: App = app): Promise<Response> =>
  fetch(`http://127.0.0.1:${to.port}${path}`, init);
const post = (
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> =>
  call(path, {
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...headers },
    method: 'POST',
  });

/** The request for this path and every step inside it. */
async function run(path: string): Promise<{ request: StepEvent; steps: StepEvent[] }> {
  const request = await until(
    () => server.all('request').findLast((step) => step.url?.split('?')[0] === path),
    `${path} to arrive`,
  );
  await until(
    () =>
      [...server.steps.values()].every(
        (step) => step.contextId !== request.contextId || step.status !== 'running',
      ),
    `${path} to finish`,
  );
  return {
    request,
    steps: [...server.steps.values()].filter(
      (step) => step.contextId === request.contextId && step !== request,
    ),
  };
}

before(async () => {
  const port = await server.listen();
  const args = ['--conditions=development'];
  // One after the other: both create the same tables, and Postgres can refuse that at the same moment.
  // An app that did start is then also known to `after`, or it would keep this file from ending.
  app = await startApp('app.ts', { args, env: { TEST_PREFIX: `on${process.pid}` }, server: port });
  plain = await startApp('app.ts', { args, env: { TEST_PREFIX: `off${process.pid}` } });
  await until(() => server.connected, 'the SDK to connect');
});
after(async () => {
  await Promise.all([app?.stop(), plain?.stop()]);
  server.close();
});

for (const path of [
  '/postgres',
  '/pg',
  '/cursors',
  '/order',
  '/unhandled',
  '/fetch',
  '/mail',
  '/step',
  '/bulk',
  '/spreads',
  '/hides',
  '/mails',
  '/moved',
  '/half',
  '/form',
  '/crash',
]) {
  test(`${path} gives the app the same result with and without the SDK`, async () => {
    const clean = async (response: Response): Promise<unknown> => [
      response.status,
      (await response.text())
        .replaceAll(/127\.0\.0\.1:\d+/gu, 'host')
        .replaceAll(/<[^>@]+@[^>]+>/gu, '<id>'),
    ];
    const expected = await clean(await call(path, undefined, plain));
    assert.notEqual((expected as unknown[])[1], 'null');
    assert.deepEqual(await clean(await call(path)), expected);
  });
}

test('captures postgres.js queries with their final SQL, values, rows and errors', async () => {
  await call('/postgres');
  const { steps } = await run('/postgres');
  const queries = steps.filter(({ kind }) => kind === 'query');
  const read = queries.find(({ sql }) => sql?.includes('as two'));
  assert.equal(read?.sql, 'select $1::int as one, $2 as two');
  assert.deepEqual(read?.params, ['1', 'two']);
  assert.equal(read?.rows, 1);
  const failed = queries.find(({ status }) => status === 'failed');
  assert.match(failed?.error?.message ?? '', /relation "missing" does not exist/u);
  assert.equal(failed?.error?.code, '42P01');
  const insert = queries.find(({ write }) => write);
  assert.equal(insert?.title, 'Added to notes');
  assert.match(insert?.sql ?? '', /insert into notes \("body"\)values\(\$1\)/u);
  assert.deepEqual(insert?.params, ['from helper']);
});

test('captures pg queries made with promises, callbacks and a client', async () => {
  await call('/pg');
  const { steps } = await run('/pg');
  const sql = steps.map((step) => `${step.status} ${step.sql} ${step.rows}`);
  assert.deepEqual(sql.toSorted(), [
    'failed broken 0',
    'failed select * from missing 0',
    'ok select $1::int as one 1',
    'ok select $1::text as t 1',
    'ok select 2 as two 1',
    'ok select 3 as three 1',
  ]);
});

test('asks each driver for the rows that a query read, and changes nothing', async () => {
  const sql = postgres(
    process.env['TEST_DATABASE_URL'] ?? 'postgres://test:test@127.0.0.1:55433/test',
    { max: 1, onnotice: () => undefined },
  );
  // A harmless look at this view would write a row. Only the read-only transaction stops it.
  await sql.unsafe(`
    drop view if exists trap; drop table if exists trapped cascade;
    create table trapped (id int);
    create or replace function spring() returns int language plpgsql volatile as
      $$ begin insert into trapped values (1); return 1; end $$;
    create view trap as select spring() as id`);
  try {
    for (const path of ['/postgres', '/pg']) {
      await call('/postgres');
      await call(path);
      const ask = async (text: string, params: unknown[]): Promise<SavedRows> => {
        const requestId = `${path} ${text}`;
        server.send({ reads: [{ params, sql: text } as ReadQuery], requestId, type: 'rows' });
        return until(() => server.rows.get(requestId), `the rows for ${path}`);
      };
      const find = 'select id from notes where body = $1 limit 1';
      assert.equal((await ask(find, ['from helper']))['notes']?.[0]?.['body'], 'from helper', path);
      assert.deepEqual(await ask('select id from trap', []), {}, path);
      assert.deepEqual(await ask('select id from trap where id = $1', [1]), {}, path);
      assert.equal((await sql`select from trapped`).length, 0, path);
      // The app's own pool is still whole, and can still write.
      assert.equal((await ask(`${find} `, ['from helper']))['notes']?.length, 1, path);
      assert.equal((await call(path)).status, 200, path);
    }
  } finally {
    await sql.unsafe('drop view trap; drop function spring; drop table trapped');
    await sql.end();
  }
});

test('captures outgoing calls with their answers', async () => {
  await call('/fetch');
  const { steps } = await run('/fetch');
  assert.deepEqual(
    steps.map((step) => [step.status, step.statusCode ?? 0]),
    [
      ['ok', 200],
      ['failed', 503],
      ['failed', 0],
      ['ok', 200],
    ],
  );
  assert.match(steps[0]?.response ?? '', /"charged": true/u);
  assert.match(steps[2]?.error?.message ?? '', /ECONNREFUSED/u);
});

test('captures emails, custom steps and what runs inside them', async () => {
  await Promise.all([call('/mail'), call('/step')]);
  const mail = (await run('/mail')).steps;
  assert.deepEqual(
    mail.map(({ status }) => status),
    ['ok', 'failed'],
  );
  assert.equal(mail[0]?.email?.to, 'a@test.dev, b@test.dev');
  assert.equal(mail[0]?.email?.from, 'App <app@test.dev>');
  const { steps } = await run('/step');
  const later = steps.find(({ title }) => title === 'Later');
  assert.equal(steps.find(({ kind }) => kind === 'query')?.parentId, later?.id);
  assert.equal(steps.find(({ title }) => title === 'Breaks')?.error?.name, 'TypeError');
});

test('a server error marks the request as failed', async () => {
  await call('/crash');
  const { request } = await run('/crash');
  assert.equal(request.status, 'failed');
  assert.equal(request.statusCode, 500);
});

test('follows a job from the click to the worker, then replays only that job', async () => {
  await post(
    '/invite',
    { to: 'dana@acme.test' },
    { cookie: 'replayground_click=Send%20invite; session=plain-secret-9' },
  );
  const { request, steps } = await run('/invite');
  assert.equal(request.click, 'Send invite');
  const queued = steps.find(({ kind }) => kind === 'enqueue');
  assert.equal(queued?.title, 'Send invite');
  const attempts = (): StepEvent[] =>
    server
      .all('job')
      .filter(({ job }) => job?.id === queued?.job?.id && job?.prefix === queued?.job?.prefix);
  const first = await until(() => attempts()[0], 'the first attempt');
  assert.equal(first.error?.message, 'No template named invite');
  assert.match(first.error?.stack ?? '', /fixtures\/app\.ts:\d+/u);

  assert.equal(first.retryAt, undefined);

  await post('/invite', { to: 'retry@acme.test' });
  const retried = await until(
    () => server.all('job').find(({ payload }) => payload?.includes('retry@')),
    'the attempt that is tried again',
  );
  assert.ok(Math.abs((retried.retryAt ?? 0) - Date.now() - 3_600_000) < 5000);

  await call('/fix');
  assert.ok(first.job);
  server.send({ command: { commandId: 'c1', job: first.job, kind: 'job' }, type: 'replay' });
  const second = await until(() => attempts()[1], 'the replayed attempt');
  assert.equal(second.status, 'ok');
  assert.equal(second.attempt, 2);
  assert.deepEqual(server.results.at(-1), { commandId: 'c1', ok: true });
  const inside = [...server.steps.values()].filter(
    (step) => step.contextId === second.id && step.id !== second.id,
  );
  assert.deepEqual(
    inside.map(({ kind }) => kind),
    ['fetch', 'fetch', 'query', 'email'],
  );
});

test('a held replay reaches no outside service and sends no email', async () => {
  const last = server.all('job').findLast(({ title }) => title === 'Send invite');
  const charge = server.all('fetch').findLast(({ url }) => url?.endsWith('/charge'));
  const legacy = server.all('fetch').findLast(({ url }) => url?.endsWith('/legacy-charge'));
  assert.match(legacy?.response ?? '', /charged/u, 'the answer given to node:http is recorded');
  const before = ((await (await call('/outcomes')).json()) as string[]).filter((line) =>
    line.startsWith('outside POST'),
  ).length;
  assert.ok(last?.job && charge?.url);
  server.send({
    command: {
      commandId: 'c2',
      hold: [
        {
          body: charge.response ?? '',
          headers: charge.headers ?? {},
          method: 'POST',
          statusCode: 200,
          url: charge.url,
        },
        {
          body: '{"charged":"from the recording"}',
          headers: { 'content-type': 'application/json' },
          method: 'POST',
          statusCode: 200,
          url: legacy?.url ?? '',
        },
      ],
      job: last.job,
      kind: 'job',
    },
    type: 'replay',
  });
  const replayed = await until(
    () => server.all('job').find(({ attempt, title }) => title === 'Send invite' && attempt === 3),
    'the held replay',
  );
  assert.equal(replayed.status, 'ok');
  const held = [...server.steps.values()].filter(
    (step) => step.contextId === replayed.id && step.held === true,
  );
  assert.deepEqual(
    held.map(({ kind }) => kind),
    ['fetch', 'fetch', 'email'],
  );
  const now = ((await (await call('/outcomes')).json()) as string[]).filter((line) =>
    line.startsWith('outside POST'),
  ).length;
  assert.equal(now, before);
  const outcomes = (await (await call('/outcomes')).json()) as string[];
  assert.ok(outcomes.includes('answered {"charged":"from the recording"}'));
  // The recorded answer comes from a server inside the SDK, which is not part of the app.
  assert.deepEqual(
    [...server.steps.values()].filter(
      ({ kind, startedAt, url }) =>
        kind === 'request' && startedAt >= replayed.startedAt && url?.includes('charge'),
    ),
    [],
  );
});

const outcomesOf = async (start: string): Promise<string[]> =>
  ((await (await call('/outcomes')).json()) as string[]).filter((line) => line.startsWith(start));
test('captures cursors and query objects once, and reads an email that is already written', async () => {
  await call('/cursors');
  const { steps } = await run('/cursors');
  const queries = steps.filter(({ kind }) => kind === 'query');
  assert.deepEqual(
    queries.map(({ rows, status }) => [status, rows]),
    [
      ['ok', 5],
      ['ok', 4],
      ['failed', 0],
      ['ok', 1],
      ['failed', 0],
      ['ok', 0],
      ['ok', 2],
      ['ok', 5],
      ['ok', 5],
      ['failed', 0],
      ['failed', 0],
      ['ok', 3],
      ['ok', 1],
      ['ok', 0],
    ],
    queries.map(({ sql }) => sql).join(),
  );
  await call('/raw-email');
  const { email } = (await run('/raw-email')).steps.find(({ kind }) => kind === 'email') ?? {};
  assert.deepEqual(
    [email?.from, email?.to, email?.subject, email?.text],
    ['a@test.dev', 'b@test.dev, c@test.dev', 'Written', 'Hello'],
  );
});

async function runJob(name: string): Promise<StepEvent> {
  const known = new Set(server.all('job').map(({ id }) => id));
  await call('/queue', { body: name, method: 'POST' });
  const title = name === 'outside' ? 'Outside' : 'Slow mail';
  return until(
    () => server.all('job').find((step) => !known.has(step.id) && step.title === title),
    `the job ${name}`,
  );
}

test('a held replay stays held while recording is paused', async () => {
  const first = await runJob('slow-mail');
  assert.ok(first.job);
  assert.equal((await outcomesOf('mail <held')).length, 0);
  const pause = (recording: boolean): void => server.send({ ...server.settings, recording });
  try {
    // Paused before it starts.
    pause(false);
    server.send({
      command: { commandId: 'p1', hold: [], job: first.job, kind: 'job' },
      type: 'replay',
    });
    await untilAsync(async () => (await outcomesOf('mail')).length === 2, 'the paused replay');
    assert.equal((await outcomesOf('mail <held')).length, 1);
    pause(true);
    // Paused in the middle, before the email.
    server.send({
      command: { commandId: 'p2', hold: [], job: first.job, kind: 'job' },
      type: 'replay',
    });
    await until(
      () => [...server.steps.values()].find((step) => step.kind === 'job' && step.attempt === 3),
      'the replay to start',
    );
    pause(false);
    await untilAsync(async () => (await outcomesOf('mail')).length === 3, 'the second replay');
    assert.equal((await outcomesOf('mail <held')).length, 2);
  } finally {
    pause(true);
    // The switch takes a moment to reach the app.
    const before = server.all('request').length;
    await untilAsync(async () => {
      await call('/outcomes');
      return server.all('request').length > before;
    }, 'recording to go on');
  }
});

test('the queue does not run a failed held replay again by itself', async () => {
  const first = await runJob('outside');
  assert.equal(first.status, 'ok');
  assert.ok(first.job);
  const before = await outcomesOf('outside GET /stubborn');
  server.send({
    command: { commandId: 's1', hold: [], job: first.job, kind: 'job' },
    type: 'replay',
  });
  const again = await until(
    () => server.all('job').find(({ attempt, job }) => job?.id === first.job?.id && attempt === 2),
    'the held replay',
  );
  assert.equal(again.status, 'failed');
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(await outcomesOf('outside GET /stubborn'), before);
  assert.equal(server.all('job').filter(({ job }) => job?.id === first.job?.id).length, 2);
});

test('a held replay follows a recorded redirect', async () => {
  await call('/moved');
  const { request, steps } = await run('/moved');
  const hold = steps
    .filter(({ kind }) => kind === 'fetch')
    .map(({ headers, method, response, statusCode, url }) => ({
      body: response ?? '',
      headers: headers ?? {},
      method: method ?? 'GET',
      statusCode: statusCode ?? 0,
      url: url ?? '',
    }));
  assert.deepEqual(
    hold.map(({ statusCode }) => statusCode),
    [302, 200],
  );
  server.send({
    command: { commandId: 'm1', hold, kind: 'request', sealed: request.sealed ?? '' },
    type: 'replay',
  });
  const again = await until(
    () => server.all('request').find(({ replayId }) => replayId === 'm1'),
    'the held replay',
  );
  assert.equal(again.statusCode, 200);
  const inside = [...server.steps.values()].filter(
    ({ contextId, kind }) => contextId === again.contextId && kind === 'fetch',
  );
  assert.deepEqual(
    inside.map(({ statusCode }) => statusCode),
    [200],
  );
});

test('shows what was sent at that moment, and an answer that broke off', async () => {
  await call('/mails');
  const { steps } = await run('/mails');
  assert.deepEqual(
    steps.filter(({ kind }) => kind === 'email').map(({ email }) => email?.to),
    ['first@test.dev', 'second@test.dev'],
  );
  assert.match(steps.find(({ title }) => title === 'Price')?.payload ?? '', /"total": 1/u);
  await call('/half');
  const half = (await run('/half')).steps.find(({ kind }) => kind === 'fetch');
  assert.equal(half?.status, 'failed');
});

test('keeps a request whose query names a file, and leaves out files', async () => {
  await post('/invite?filename=photo.png', { to: 'file@test.dev' });
  await call('/logo.png');
  await call('/mail?after=1');
  await run('/mail');
  await until(
    () => server.all('request').some(({ url }) => url?.includes('photo.png')),
    'the request that names a file',
  );
  assert.ok(!server.all('request').some(({ url }) => url?.includes('/logo.png')));
});

test('a held replay queues no job, and stops clients that it cannot answer', async () => {
  const counts = async (): Promise<unknown> => [
    await (await call('/later')).json(),
    ((await (await call('/outcomes')).json()) as string[]).filter((line) =>
      /undici|kept/u.test(line),
    ).length,
  ];
  assert.deepEqual(await (await call('/spreads')).json(), [
    'single',
    ['bulk'],
    ['parent', ['child']],
    'repeated',
    200,
    200,
    200,
  ]);
  const { request } = await run('/spreads');
  const queued = [...server.steps.values()].filter(
    ({ contextId, kind }) => contextId === request.contextId && kind === 'enqueue',
  );
  assert.deepEqual(
    queued.map(({ job, title }) => [title, job?.queue, (job?.id ?? '') !== '']),
    ['Parent', 'Child', 'Repeated', 'Single', 'Bulk'].map((title) => [title, 'later', true]),
    'flows and repeated jobs are followed like any other job',
  );
  const before = await counts();
  server.send({
    command: { commandId: 'h1', hold: [], kind: 'request', sealed: request.sealed ?? '' },
    type: 'replay',
  });
  const again = await until(
    () => server.all('request').find(({ replayId }) => replayId === 'h1'),
    'the held replay',
  );
  assert.equal(again.statusCode, 200);
  const held = [...server.steps.values()].filter(
    (step) => step.contextId === again.contextId && step.held === true,
  );
  assert.deepEqual(
    held
      .filter(({ kind }) => kind === 'enqueue')
      .map(({ title }) => title)
      .toSorted(),
    ['Bulk', 'Child', 'Parent', 'Repeated', 'Single'],
  );
  const calls = held.filter(({ kind }) => kind === 'fetch');
  assert.deepEqual(
    calls.map(({ error }) => error?.message.includes('no recorded answer')),
    [true, true, true],
  );
  assert.deepEqual(await counts(), before);
});

test('runs a job that was never in this Redis, with the answers of the run it came from', async () => {
  const last = server.all('job').findLast(({ title }) => title === 'Send invite');
  const calls = server.all('fetch').filter(({ url }) => url?.includes('charge'));
  assert.ok(last?.job);
  const outsideCalls = async (): Promise<number> =>
    ((await (await call('/outcomes')).json()) as string[]).filter((line) =>
      line.startsWith('outside POST'),
    ).length;
  const before = await outsideCalls();
  const attempts = (id: string): StepEvent[] =>
    server.all('job').filter(({ job }) => job?.id === id);
  const answers = calls.slice(-2).map(({ url }) => ({
    body: '{"charged":"elsewhere"}',
    headers: { 'content-type': 'application/json' },
    method: 'POST',
    statusCode: 200,
    url: url ?? '',
  }));
  // Counted ids come from the other computer, chosen ones from the server.
  for (const id of ['987654', 'shared-1']) {
    const send = (commandId: string, data = '{"to":"noa@acme.test"}'): void =>
      server.send({
        command: {
          commandId,
          create: { data, name: 'send-invite' },
          hold: answers,
          job: { ...(last.job as NonNullable<typeof last.job>), id },
          kind: 'job',
        },
        type: 'replay',
      });
    send(`${id} first`);
    const first = await until(() => attempts(id)[0], `job ${id}`);
    assert.deepEqual([first.status, first.attempt, first.maxAttempts], ['ok', 1, 1]);
    assert.match(first.payload ?? '', /noa@acme\.test/u);
    assert.deepEqual(
      [...server.steps.values()]
        .filter((step) => step.contextId === first.id && step.held === true)
        .map(({ kind }) => kind),
      ['fetch', 'fetch', 'email'],
    );
    send(`${id} again`);
    await until(() => attempts(id)[1], `job ${id} again`);
  }
  assert.equal(await outsideCalls(), before);
  assert.deepEqual(
    server.results.filter(({ ok }) => !ok),
    [],
  );
  const local = server.all('job').find(({ title }) => title === 'One');
  assert.ok(local?.job);
  server.send({
    command: {
      commandId: 'clash',
      create: { data: '{"to":"noa@acme.test"}', name: 'send-invite' },
      job: local.job,
      kind: 'job',
    },
    type: 'replay',
  });
  const clash = await until(
    () => server.results.find(({ commandId }) => commandId === 'clash'),
    'the refusal',
  );
  assert.match(clash.message ?? '', /already has a different job/u);
});

test('replays a request with its original body, cookies and signature', async () => {
  await post(
    '/secrets',
    { email: 'a@test.dev', password: 'plain-secret-10' },
    { cookie: 'session=plain-secret-11', 'x-signature': 'plain-secret-12' },
  );
  const { request } = await run('/secrets');
  assert.ok(request.sealed);
  server.send({
    command: { commandId: 'c3', kind: 'request', sealed: request.sealed },
    type: 'replay',
  });
  const again = await until(
    () => server.all('request').find(({ replayId }) => replayId === 'c3'),
    'the replayed request',
  );
  assert.equal(again.payload, request.payload);
  assert.equal(again.statusCode, 200);
});

test('replays a request whose visitor closed the connection right away', async () => {
  const response = await fetch(`http://127.0.0.1:${app.port}/outcomes?closed=1`, {
    headers: { connection: 'close' },
  });
  await response.text();
  const { sealed = '' } = await until(
    () => server.all('request').find(({ url }) => url?.includes('closed=1')),
    'the request',
  );
  server.send({ command: { commandId: 'c4', kind: 'request', sealed }, type: 'replay' });
  const again = await until(
    () => server.all('request').find(({ replayId }) => replayId === 'c4'),
    'the replayed request',
  );
  assert.equal(again.statusCode, 200);
});

test('offers no replay of a body that it does not have in full', async () => {
  const chunk = Buffer.alloc(64 * 1024, 97);
  const named = (name: string): Promise<StepEvent> =>
    until(() => server.all('request').find(({ url }) => url?.includes(name)), name);
  const send = (name: string, size: number, count: number): http.ClientRequest => {
    const request = http.request({
      headers: { 'content-length': String(size) },
      method: 'POST',
      path: `/outcomes?${name}`,
      port: app.port,
    });
    request.on('error', () => undefined).on('response', (response) => response.resume());
    for (let index = 0; index < count; index += 1) request.write(chunk);
    return request;
  };
  // Four of these fill the space exactly, so the fifth is the one that is missing.
  send('five', chunk.length * 5, 5).end();
  assert.equal((await named('five')).sealed, undefined);
  send('four', chunk.length * 4, 4).end();
  assert.notEqual((await named('four')).sealed, undefined);
});

test('masks secrets before anything leaves the app', async () => {
  await run('/secrets');
  const leaked = server.raw.match(/(?:plain-secret|hunter-secret)[\w-]*/gu) ?? [];
  assert.deepEqual([...new Set(leaked)], []);
  assert.doesNotMatch(server.raw, /abcdefghijklmnopqrstuvwxyz0123/u);
});

test('finds errors the app hid, only while the switch is on', { timeout: 15_000 }, async () => {
  assert.equal(server.hidden.length, 0);
  server.send({ ...server.settings, hiddenErrors: true });
  // The debugger needs a moment to attach.
  const isFound = (): HiddenError | undefined =>
    server.hidden.find(({ error }) => error.message === 'No seats left');
  while (isFound() === undefined) await call('/hides');
  await until(
    () =>
      server
        .all('request')
        .some((step) => step.id === isFound()?.contextId && step.url === '/hides'),
    'the request that hid it',
  );
  server.send({ ...server.settings, hiddenErrors: false });
  // Switching off is not instant either. It has to happen, and then stay that way.
  const isQuiet = async (): Promise<boolean> => {
    const count = server.hidden.length;
    await call('/hides');
    await new Promise((resolve) => setTimeout(resolve, 500));
    return server.hidden.length === count;
  };
  while (!(await isQuiet()));
  assert.ok(await isQuiet());
});

test('records nothing while paused', async () => {
  server.send({ ...server.settings, recording: false });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const count = server.steps.size;
  await call('/postgres');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(server.steps.size, count);
});

test('the app keeps answering when Replayground closes in the middle of a request', async () => {
  const slow = Promise.all(Array.from({ length: 20 }, () => call('/postgres')));
  server.close();
  for (const response of await slow) assert.equal(response.status, 200);
  assert.equal((await call('/postgres')).status, 200);
  assert.equal(app.child.exitCode, null);
});
