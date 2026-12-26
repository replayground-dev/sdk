// Shows which functions of the SDK take time in the app's thread. `node bench/profile.ts fetch`
import { setTimeout as sleep } from 'node:timers/promises';
import { FakeServer, startApp, until } from '../packages/sdk/test/helpers.ts';

const route = process.argv[2] ?? 'fetch';
const server = new FakeServer();
const app = await startApp(new URL('./app.ts', import.meta.url).href, {
  server: await server.listen(),
});
await until(() => server.connected, 'the SDK to connect');
const get = async (): Promise<void> =>
  void (await (await fetch(`http://127.0.0.1:${app.port}/${route}`)).text());
for (let index = 0; index < 400; index += 1) await get();
app.child.kill('SIGUSR1');
await sleep(500);
const [target] = (await (await fetch('http://127.0.0.1:9229/json')).json()) as {
  webSocketDebuggerUrl: string;
}[];
const socket = new WebSocket(target?.webSocketDebuggerUrl ?? '');
const waiting = new Map<number, (value: any) => void>();
socket.onmessage = ({ data }) => {
  const { id, result } = JSON.parse(String(data));
  waiting.get(id)?.(result);
};
await new Promise((resolve) => (socket.onopen = resolve));
let last = 0;
const call = (method: string, params = {}): Promise<any> =>
  new Promise((resolve) => {
    waiting.set((last += 1), resolve);
    socket.send(JSON.stringify({ id: last, method, params }));
  });
await call('Profiler.enable');
await call('Profiler.setSamplingInterval', { interval: 100 });
const REQUESTS = 250;
const ROUNDS = 6;
type Totals = Map<string, number>;
const totals: Record<'on' | 'off', Totals> = { off: new Map(), on: new Map() };
// Taking turns cancels slow drift.
for (let round = 0; round < ROUNDS * 2; round += 1) {
  const state = round % 2 === 0 ? 'on' : 'off';
  server.send({ ...server.settings, recording: state === 'on' });
  await sleep(150);
  await call('Profiler.start');
  for (let index = 0; index < REQUESTS; index += 1) await get();
  await sleep(250);
  const { profile } = await call('Profiler.stop');
  const interval = (profile.endTime - profile.startTime) / profile.samples.length;
  for (const {
    callFrame: { functionName, lineNumber, url },
    hitCount,
  } of profile.nodes) {
    const name = `${functionName || '(anonymous)'} ${url.split('/').slice(-2).join('/')}:${lineNumber + 1}`;
    if (name.startsWith('(idle)')) continue;
    totals[state].set(
      name,
      (totals[state].get(name) ?? 0) + (hitCount * interval) / (REQUESTS * ROUNDS * 20),
    );
  }
}
const sum = (values: Iterable<number>): number =>
  [...values].reduce((all, value) => all + value, 0);
const names = new Set([...totals.on.keys(), ...totals.off.keys()]);
const rows = [...names].map(
  (name) => [name, (totals.on.get(name) ?? 0) - (totals.off.get(name) ?? 0)] as const,
);
console.log(
  `${route}: ${(sum(totals.on.values()) - sum(totals.off.values())).toFixed(1)} µs more for each step while recording`,
);
for (const [name, time] of rows.toSorted((a, b) => b[1] - a[1]).slice(0, 24))
  console.log(`${time.toFixed(2).padStart(7)}  ${name}`);
await app.stop();
server.close();
process.exit();
