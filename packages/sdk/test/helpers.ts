import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  AgentMessage,
  HiddenError,
  ProcessInfo,
  ReplayResult,
  SavedRows,
  ServerMessage,
  StepEvent,
} from '@replayground/protocol';

export const REGISTER = pathToFileURL(
  fileURLToPath(new URL('../dist/register.js', import.meta.url)),
).href;
export const fixture = (name: string): string =>
  fileURLToPath(new URL(name, new URL('./fixtures/', import.meta.url)));

/** Tests must never touch the key in the real home folder. */
export const home = mkdtempSync(join(tmpdir(), 'replayground-home-'));
const key = randomBytes(32).toString('hex');
/** Where the server would have written it. */
export const writeAccessKey = (folder: string): void =>
  writeFileSync(join(folder, 'access-key'), `${key}\n`, { mode: 0o600 });
writeAccessKey(home);
const prove = (text: string): string => createHmac('sha256', key).update(text).digest('hex');
process.on('exit', () => rmSync(home, { force: true, recursive: true }));

export async function until<T>(
  read: () => T | undefined | false,
  what: string,
  ms = 8000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The same for something that has to be asked. */
export async function untilAsync(read: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!(await read())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Stands in for the local server and keeps everything an app sends, exactly as it was sent. */
export class FakeServer {
  readonly steps = new Map<string, StepEvent>();
  readonly hidden: HiddenError[] = [];
  readonly results: ReplayResult[] = [];
  readonly rows = new Map<string, SavedRows>();
  readonly changes = new Map<string, Extract<AgentMessage, { type: 'changes' }>>();
  readonly unread = new Map<string, readonly string[] | undefined>();
  readonly notReady = new Set<string>();
  readonly processes = new Map<string, ProcessInfo>();
  raw = '';
  dropped = 0;
  settings: Extract<ServerMessage, { type: 'settings' }> = {
    disabledAddons: [],
    hiddenErrors: false,
    mask: [],
    recording: true,
    type: 'settings',
  };
  readonly #streams = new Set<ServerResponse>();
  readonly #nonces = new Set<string>();
  /** What was asked of this server, and whether it shows that it knows the key. */
  readonly asked: string[] = [];
  isHonest = true;
  refused = 0;
  readonly #server = createServer((request, response) => {
    const port = request.socket.localPort ?? 0;
    const address = new URL(request.url ?? '/', 'http://localhost');
    this.asked.push(`${request.method} ${address.pathname}`);
    if (address.pathname === '/agent/hello') {
      const nonce = randomBytes(16).toString('hex');
      this.#nonces.add(nonce);
      const proof = prove(`server:${port}:${address.searchParams.get('nonce')}`);
      response.end(
        JSON.stringify({ nonce, proof: this.isHonest ? proof : proof.replace(/./gu, '0') }),
      );
      return;
    }
    const [nonce = '', proof] = String(request.headers['x-replayground-proof']).split('.');
    if (!this.#nonces.delete(nonce) || proof !== prove(`client:${port}:${nonce}`)) {
      this.refused += 1;
      response.writeHead(403).end();
      return;
    }
    response.writeHead(200);
    response.flushHeaders();
    this.#streams.add(response);
    response.write(`${JSON.stringify(this.settings)}\n`);
    let buffer = '';
    request.setEncoding('utf8');
    request.on('error', () => undefined);
    request.on('data', (chunk: string) => {
      this.raw += chunk;
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) this.#read(JSON.parse(line) as AgentMessage);
    });
    response.on('close', () => this.#streams.delete(response));
  });

  #read(message: AgentMessage): void {
    if (message.type === 'hello') this.processes.set(message.process.id, message.process);
    else if (message.type === 'hidden') this.hidden.push(...message.errors);
    else if (message.type === 'replayed') this.results.push(message.result);
    else if (message.type === 'changes') this.changes.set(message.stepId, message);
    else if (message.type === 'rows') {
      this.rows.set(message.requestId, message.rows);
      this.unread.set(message.requestId, message.unread);
      if (message.notReady === true) this.notReady.add(message.requestId);
    } else if (message.type === 'steps') {
      this.dropped += message.dropped;
      for (const step of message.steps) this.steps.set(step.id, step);
    }
  }
  async listen(): Promise<number> {
    this.#server.listen(0, '127.0.0.1');
    await once(this.#server, 'listening');
    return (this.#server.address() as AddressInfo).port;
  }
  send(message: ServerMessage): void {
    for (const stream of this.#streams) stream.write(`${JSON.stringify(message)}\n`);
  }
  get connected(): boolean {
    return this.#streams.size > 0;
  }
  all(kind: StepEvent['kind']): StepEvent[] {
    return [...this.steps.values()].filter(
      (step) => step.kind === kind && step.status !== 'running',
    );
  }
  close(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }
}

export interface App {
  readonly child: ChildProcess;
  readonly port: number;
  readonly output: () => string;
  readonly stop: () => Promise<void>;
}

/** Starts a fixture and waits for the line "ready <port>". */
export async function startApp(
  file: string,
  options: {
    readonly server?: number;
    readonly args?: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
    readonly cwd?: string;
  } = {},
): Promise<App> {
  const child = spawn(
    process.execPath,
    [
      ...(options.args ?? []),
      ...(options.server === undefined ? [] : [`--import=${REGISTER}`]),
      fixture(file),
    ],
    {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: {
        ...process.env,
        REPLAYGROUND: '1',
        REPLAYGROUND_HOME: home,
        REPLAYGROUND_PORT: String(options.server ?? 1),
        ...options.env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const port = await until(
    () => /^ready (\d+)$/mu.exec(output)?.[1] ?? (child.exitCode !== null && `exit ${output}`),
    `${file} to start`,
    20_000,
  ).catch((error: unknown) => {
    // It would keep the test run from ending.
    child.kill();
    throw error;
  });
  if (port.startsWith('exit')) throw new Error(`${file} stopped:\n${output}`);
  return {
    child,
    output: () => output,
    port: Number(port),
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill();
      await once(child, 'exit');
    },
  };
}
