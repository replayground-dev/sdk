// Checks the promise that matters most: the app must not feel the SDK.
// Part 1 switches recording on and off inside one process, so nothing else differs.
// Part 2 compares a plain app with one that has the SDK loaded but paused.
// Both parts also compare the same state with itself, which shows how much this computer varies.
import { availableParallelism, loadavg } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { FakeServer, startApp, until, type App } from '../packages/sdk/test/helpers.ts';

const LIMIT_RECORDING_US = 20;
const LIMIT_PAUSED_US = 5;
const STEPS_PER_REQUEST = 20;
const REQUESTS = 8;
const SECONDS = Number(process.env['BENCH_SECONDS'] ?? 14);
/** Longer than the time the SDK waits before it hands its notes over. */
const SETTLE_MS = 200;

const file = new URL('./app.ts', import.meta.url).href;
const only = process.argv[2];
const routes = ['postgres', 'pg', 'email', 'fetch', 'jobs'].filter(
  (route) => only === undefined || route === only,
);
const get = async (app: App, path: string): Promise<string> =>
  (await fetch(`http://127.0.0.1:${app.port}/${path}`)).text();
const at = (sorted: readonly number[], share: number): number =>
  sorted[Math.floor(sorted.length * share)] ?? 0;
const median = (values: readonly number[]): number =>
  at(
    values.toSorted((a, b) => a - b),
    0.5,
  );

interface Sample {
  readonly app: number;
  readonly background: number;
  readonly time: number;
}
async function measure(app: App, route: string): Promise<Sample> {
  const [thread = 0, all = 0] = JSON.parse(await get(app, 'cpu')) as number[];
  const times: number[] = [];
  for (let index = 0; index < REQUESTS; index += 1) {
    const begun = performance.now();
    await get(app, route);
    times.push(performance.now() - begun);
  }
  await sleep(SETTLE_MS);
  const [threadAfter = 0, allAfter = 0] = JSON.parse(await get(app, 'cpu')) as number[];
  const steps = REQUESTS * STEPS_PER_REQUEST;
  return {
    app: (threadAfter - thread) / steps,
    background: (allAfter - all - threadAfter + thread) / steps,
    time: median(times),
  };
}

type Pair = readonly [Sample, Sample];
const QUIET = 0.2;
const resample = <T>(values: readonly T[]): T[] =>
  values.map(() => values[Math.floor(Math.random() * values.length)] as T);

/**
 * The difference between two states and the range that holds it 95 times out of 100. Other
 * programs can only add time, so the quietest fifth of each state is compared.
 */
function difference(pairs: readonly Pair[], key: keyof Sample): readonly [number, number, number] {
  const quiet = (from: readonly Pair[], side: 0 | 1): number =>
    at(
      from.map((pair) => pair[side][key]).toSorted((a, b) => a - b),
      QUIET,
    );
  const between = (from: readonly Pair[]): number => quiet(from, 1) - quiet(from, 0);
  const samples = Array.from({ length: 500 }, () => between(resample(pairs))).toSorted(
    (a, b) => a - b,
  );
  return [between(pairs), at(samples, 0.025), at(samples, 0.975)];
}

async function compare(
  route: string,
  title: string,
  limit: number,
  states: readonly [() => Promise<App>, () => Promise<App>],
): Promise<boolean> {
  const pairs: [Sample, Sample][] = [];
  const same: [Sample, Sample][] = [];
  const end = performance.now() + SECONDS * 1000;
  while (performance.now() < end) {
    // A, B, B, A cancels slow drift, and its two halves show the noise.
    const [a1, b1, b2, a2] = [
      await measure(await states[0](), route),
      await measure(await states[1](), route),
      await measure(await states[1](), route),
      await measure(await states[0](), route),
    ];
    pairs.push([a1, b1], [a2, b2]);
    same.push([a1, a2], [b1, b2]);
  }
  const [extra, low, high] = difference(pairs, 'app');
  const [noise] = difference(same, 'app');
  const [time, timeLow, timeHigh] = difference(pairs, 'time');
  const [background] = difference(pairs, 'background');
  const base = median(pairs.map(([a]) => a.time));
  const isSlower = timeLow > 0 && time / base > 0.03;
  const isOver = low > limit;
  const verdict = isOver || isSlower ? 'FAIL' : extra > limit ? 'unclear' : 'ok';
  console.log(
    `${route.padEnd(9)}${title.padEnd(11)}${extra.toFixed(1).padStart(6)} µs (${low.toFixed(1)} to ${high.toFixed(1)}, noise ${noise.toFixed(1)})` +
      `   background ${background.toFixed(1)} µs   response ${((time / base) * 100).toFixed(1)}% (${timeLow.toFixed(2)} to ${timeHigh.toFixed(2)} ms)   ${verdict}`,
  );
  return verdict !== 'FAIL';
}

const server = new FakeServer();
const pausedServer = new FakeServer();
pausedServer.settings = { ...pausedServer.settings, recording: false };
const [plain, paused, app] = await Promise.all([
  startApp(file),
  startApp(file, { server: await pausedServer.listen() }),
  startApp(file, { server: await server.listen() }),
]);
await until(() => server.connected && pausedServer.connected, 'the SDK to connect');
const switchTo = (recording: boolean) => async (): Promise<App> => {
  server.send({ ...server.settings, recording });
  await sleep(SETTLE_MS);
  return app;
};

console.log(
  `${availableParallelism()} cores, load ${loadavg()[0]?.toFixed(1)}. Extra time on the app's thread for each step:\n`,
);
let passed = true;
for (const route of routes) {
  for (let index = 0; index < 150; index += 1)
    await Promise.all([plain, paused, app].map((each) => get(each, route)));
  passed =
    (await compare(route, 'recording', LIMIT_RECORDING_US, [switchTo(false), switchTo(true)])) &&
    passed;
  passed =
    (await compare(route, 'paused', LIMIT_PAUSED_US, [async () => plain, async () => paused])) &&
    passed;
}
await Promise.all([plain, paused, app].map((each) => each.stop()));
server.close();
pausedServer.close();
if (server.dropped > 0) console.log(`\n${server.dropped} steps were dropped.`);
if (!passed) process.exitCode = 1;
