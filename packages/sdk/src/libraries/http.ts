import { subscribe } from 'node:diagnostics_channel';
import http, { type ClientRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { duplexPair } from 'node:stream';
import { REPLAY_HEADER, type HeldResponse } from '@replayground/protocol';
import { maskUrl } from '../mask.js';
import {
  begin,
  complete,
  current,
  enter,
  fail,
  handleHold,
  isHolding,
  isProduction,
  isRecording,
  succeed,
  takeHold,
  tell,
  within,
  type Hold,
  type Note,
} from '../notes.js';
import { reportChanges } from '../changes.js';
import { isTracking, takeTracker } from '../undo.js';

const IGNORED = /^\/(?:_next|__next|@vite|@id|favicon|\.well-known)/u;
/** Only the path counts. A query may name a file, such as `/upload?name=photo.png`. */
const ASSET =
  /^[^?]*\.(?:js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|txt|webmanifest)(?:\?|$)/u;
const MAX_BODY = 256 * 1024;

/** Keeps references to chunks that are passing by. Nothing is copied or read here. */
class Chunks {
  readonly parts: Uint8Array[] = [];
  size = 0;
  add(chunk: unknown): void {
    // One more than fits, so that a body which ends right here is not taken for one that was cut.
    if (this.size > MAX_BODY) return;
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    if (!(bytes instanceof Uint8Array)) return;
    this.parts.push(bytes);
    this.size += bytes.byteLength;
  }
}
const joined = (chunks: Chunks | undefined): Uint8Array | undefined =>
  chunks === undefined || chunks.size === 0 ? undefined : together(chunks);
/** One copy, in memory of its own, because small buffers share theirs with the rest of the app. */
function together({ parts, size }: Chunks): Uint8Array {
  const bytes = new Uint8Array(Math.min(size, MAX_BODY));
  let at = 0;
  for (const part of parts) {
    const room = bytes.byteLength - at;
    bytes.set(part.byteLength > room ? part.subarray(0, room) : part, at);
    at += Math.min(part.byteLength, room);
  }
  return bytes;
}

interface Incoming {
  readonly request: IncomingMessage;
  /** Kept from the start. Routers such as Express shorten both while they work. */
  readonly method: string;
  readonly url: string;
  readonly port: number | undefined;
  readonly body: Chunks | undefined;
}
const packIncoming = (
  { request, body, method, port, url }: Incoming,
  statusCode: number | undefined,
): unknown[] => [
  method,
  url,
  // As they came. Node only sorts them into an object when somebody asks for that.
  request.rawHeaders,
  joined(body),
  statusCode,
  port,
  (body?.size ?? 0) > MAX_BODY,
  body === undefined || request.complete,
];

const open = new WeakMap<ServerResponse, Note<Incoming, number>>();
/** The visitor may leave before the answer is complete. */
function onClose(this: ServerResponse): void {
  const note = open.get(this);
  // Until the headers are sent, the status is only what Node would have answered.
  if (note !== undefined) succeed(note, this.headersSent ? this.statusCode : 0);
}

const ports = new WeakMap<object, number>();
/** Kept from the start, because a connection forgets its port when it closes. */
function portOf(server: object, request: IncomingMessage): number | undefined {
  const known = ports.get(server);
  if (known !== undefined) return known;
  const port = request.socket.localPort;
  if (port !== undefined) ports.set(server, port);
  return port;
}

/** Servers of Replayground itself, whose requests are not the app's. */
const ours = new WeakSet<object>();
export const ignoreServer = (server: object): void => void ours.add(server);

export function watchRequests(): void {
  let seen = false;
  const announce = (): void => {
    if (seen) return;
    seen = true;
    tell({ name: 'http', type: 'library' });
  };
  // Without this, an app that has just restarted could not be asked to replay a request, and one
  // that hangs in its first request would never have said anything.
  subscribe('tracing:net.server.listen:asyncEnd', (message) => {
    const { server } = message as { readonly server: object };
    // It may have moved to another port.
    ports.delete(server);
    const isHttp = server instanceof http.Server || server instanceof https.Server;
    if (isHttp && !ours.has(server) && !isProduction()) announce();
  });
  subscribe('http.server.request.start', (message) => {
    if (!isRecording() && !isHolding()) return;
    const { request, response, server } = message as {
      readonly request: IncomingMessage;
      readonly response: ServerResponse;
      readonly server: object;
    };
    if (ours.has(server)) return enter(undefined);
    // Reading the headers makes Node parse them, so it waits unless a replay is due.
    const held = isHolding() ? takeHold(String(request.headers[REPLAY_HEADER])) : undefined;
    if (!isRecording() && held === undefined) return;
    announce();
    const { method = 'GET', url = '/' } = request;
    const hasBody = method !== 'GET' && method !== 'HEAD';
    if (IGNORED.test(url) || (!hasBody && ASSET.test(url))) {
      enter(undefined);
      return;
    }
    const body = hasBody ? new Chunks() : undefined;
    const note = begin<Incoming, number>(
      'request',
      { body, method, port: portOf(server, request), request, url },
      packIncoming,
      true,
    );
    if (body !== undefined) {
      const { push } = request;
      request.push = function replaygroundPush(chunk: unknown, encoding?: BufferEncoding) {
        if (chunk === null) complete(note as Note);
        else body.add(chunk);
        // Node reads the body outside the request's context, which would orphan everything the
        // app does once the body has arrived.
        return within(note as Note, () => push.call(this, chunk, encoding));
      };
    }
    note.hold = held;
    if (isTracking()) {
      const tracker = takeTracker(String(request.headers[REPLAY_HEADER]));
      note.tracker = tracker;
      if (tracker !== undefined) response.once('close', () => reportChanges(note as Note, tracker));
    }
    open.set(response, note);
    enter(note as Note);
    response.on('close', onClose);
  });
  subscribe('http.server.response.finish', (message) => {
    const { response } = message as { readonly response: ServerResponse };
    const note = open.get(response);
    if (note === undefined) return;
    const { statusCode } = response;
    if (statusCode >= 500) fail(note, `The server answered ${statusCode}`, statusCode);
    else succeed(note, statusCode);
  });
}

interface Outgoing {
  readonly method: string;
  /** Set when `url` is only the path, so the two are put together later. */
  readonly origin?: unknown;
  readonly url: string;
  sent?: Chunks;
  received?: Chunks;
  headers: readonly unknown[];
  status?: number;
}
const packOutgoing = (call: Outgoing, statusCode: number | undefined): unknown[] => [
  call.method,
  call.origin === undefined ? call.url : `${String(call.origin)}${call.url}`,
  joined(call.sent),
  joined(call.received),
  statusCode,
  call.headers.map((part) =>
    typeof part === 'string' ? part : Buffer.isBuffer(part) ? part.toString('latin1') : '',
  ),
];

/** Outgoing `fetch`. Node reports each stage in the context of the code that made the call. */
export function watchFetch(): void {
  const open = new WeakMap<object, Note<Outgoing, number>>();
  const on = (
    name: string,
    handler: (message: Record<string, unknown>, note: Note<Outgoing, number>) => void,
  ): void => {
    subscribe(`undici:request:${name}`, (message) => {
      const event = message as Record<string, unknown>;
      const note = open.get(event['request'] as object);
      if (note !== undefined) handler(event, note);
    });
  };
  subscribe('undici:request:create', (message) => {
    if (!isRecording() || current() === undefined) return;
    const { request } = message as {
      readonly request: {
        readonly method: string;
        readonly origin: unknown;
        readonly path: string;
      };
    };
    const note = begin<Outgoing, number>(
      'fetch',
      {
        headers: [],
        method: request.method,
        origin: request.origin,
        url: request.path,
      },
      packOutgoing,
    );
    note.held = note.hold !== undefined;
    open.set(request, note);
  });
  on('bodyChunkSent', ({ chunk }, { source }) => (source.sent ??= new Chunks()).add(chunk));
  on('headers', ({ response }, { source }) => {
    const { headers, statusCode } = response as {
      readonly headers: readonly unknown[];
      readonly statusCode: number;
    };
    source.headers = headers;
    source.status = statusCode;
  });
  on('bodyChunkReceived', ({ chunk }, { source }) => (source.received ??= new Chunks()).add(chunk));
  on('trailers', (_, note) => {
    const code = note.source.status ?? 0;
    if (code >= 400) fail(note, `It answered ${code}`, code);
    else succeed(note, code);
  });
  on('error', ({ error }, note) => fail(note, error));
}

const isSame = (answer: HeldResponse, method: string, url: URL): boolean => {
  const recorded = new URL(answer.url);
  return (
    answer.method === method &&
    recorded.origin === url.origin &&
    // The recorded address has its secrets hidden.
    (recorded.pathname === url.pathname || recorded.pathname === maskUrl(url.pathname))
  );
};
/** Each recorded answer is given once, in the order the service gave them. */
function takeAnswer({ responses }: Hold, method: string, url: URL): HeldResponse | undefined {
  const index = responses.findIndex((answer) => isSame(answer, method, url));
  return index === -1 ? undefined : responses.splice(index, 1)[0];
}
/** Where a recorded answer sends the browser or `fetch` next. */
function redirectOf({ headers, statusCode }: HeldResponse, from: URL): URL | undefined {
  if (![301, 302, 303, 307, 308].includes(statusCode)) return undefined;
  const location = Object.entries(headers).find(([name]) => name.toLowerCase() === 'location')?.[1];
  return location !== undefined && URL.canParse(location, from)
    ? new URL(location, from)
    : undefined;
}
const noAnswer = (url: URL): TypeError =>
  new TypeError(
    `Replayground held a call to ${url.host}${url.pathname}, but has no recorded answer for it.`,
  );

interface UndiciRequest {
  readonly origin: unknown;
  readonly path: string;
  aborted: boolean;
  /** Undici 7, and Node 24 and 25. */
  onError?(error: Error): void;
  /** Undici 8, and Node 26. The first one also works for a request that has no connection yet. */
  onQueuedAbort?(error: Error): void;
  onResponseError?(error: Error): void;
}
/** Ends a request before anything is sent. An error thrown here would end the app instead. */
function stop(request: UndiciRequest, error: Error): void {
  if (request.onQueuedAbort !== undefined) request.onQueuedAbort(error);
  else if (request.onResponseError !== undefined) request.onResponseError(error);
  else if (request.onError !== undefined) request.onError(error);
  // A version that renamed them again. A call that never ends is better than one that is sent.
  else request.aborted = true;
}

/**
 * Answers from the recording during a held replay. `fetch` is only replaced once such a replay
 * is asked for, and every other call still goes straight through.
 */
export function holdFetch(): void {
  handleHold(() => {
    holdNodeHttp();
    // The `undici` package, and code that kept its own copy of `fetch`, do not pass through the
    // function below. They cannot be answered, but they can be stopped before anything is sent.
    subscribe('undici:request:create', (message) => {
      if (current()?.hold === undefined) return;
      const { request } = message as { readonly request: UndiciRequest };
      stop(request, noAnswer(new URL(request.path, String(request.origin))));
    });
    const original = globalThis.fetch;
    globalThis.fetch = async function replaygroundFetch(input, init) {
      const held = current()?.hold;
      if (held === undefined) return original.call(this, input, init);
      const request = new Request(input, init);
      let url = new URL(request.url);
      const sent = new Chunks();
      sent.add(new Uint8Array(await request.clone().arrayBuffer()));
      const received = new Chunks();
      const note = begin<Outgoing, number>(
        'fetch',
        { headers: [], method: request.method, received, sent, url: request.url },
        packOutgoing,
      );
      note.held = true;
      let answer = takeAnswer(held, request.method, url);
      // Every stop of a redirect was recorded on its own. The app only sees the last one.
      for (let hops = 0; request.redirect === 'follow' && hops < 20; hops += 1) {
        const next = answer === undefined ? undefined : redirectOf(answer, url);
        if (answer === undefined || next === undefined) break;
        const isRead =
          answer.statusCode === 303 || (answer.statusCode < 303 && request.method === 'POST');
        const method = isRead && request.method !== 'HEAD' ? 'GET' : request.method;
        url = next;
        answer = takeAnswer(held, method, url);
      }
      if (answer === undefined) {
        const error = noAnswer(url);
        fail(note, error);
        throw error;
      }
      received.add(answer.body);
      note.source.headers = Object.entries(answer.headers).flat();
      succeed(note, answer.statusCode);
      const empty = [101, 204, 205, 304].includes(answer.statusCode) || request.method === 'HEAD';
      return new Response(empty ? null : answer.body, {
        headers: answer.headers,
        status: answer.statusCode,
      });
    };
  });
}

const ANSWER_HEADER = 'x-replayground-answer';
const answers = new Map<string, HeldResponse>();
/** Where a held request was going. */
const addresses = new WeakMap<ClientRequest, URL>();
let answerServer: http.Server | undefined;

const answerRecorded: http.RequestListener = (request, response) => {
  const id = String(request.headers[ANSWER_HEADER]);
  const answer = answers.get(id);
  answers.delete(id);
  const { connection: _, 'transfer-encoding': __, ...headers } = answer?.headers ?? {};
  request.resume();
  response.writeHead(answer?.statusCode ?? 500, headers);
  response.end(answer?.body);
};

/** Gives the recorded answer over a pair of streams, so nothing opens a port. */
function answerLocally(): ReturnType<typeof duplexPair>[0] {
  if (answerServer === undefined) {
    answerServer = http.createServer(answerRecorded);
    ignoreServer(answerServer);
  }
  const [near, far] = duplexPair();
  answerServer.emit('connection', far);
  return near;
}

type Request = (...args: unknown[]) => ClientRequest;
/** The same as above for libraries that use `node:http`, such as axios and Stripe. */
function holdNodeHttp(): void {
  const { request: plainRequest } = http;
  let isAnswering = false;
  // A library that kept its own copy of `request` cannot be answered, but it can be stopped.
  subscribe('http.client.request.created', (message) => {
    if (isAnswering || current()?.hold === undefined) return;
    const { request } = message as { readonly request: ClientRequest };
    request.destroy(noAnswer(new URL(`${request.protocol}//${request.host}${request.path}`)));
  });
  for (const library of [http, https] as unknown as Record<'request' | 'get', Request>[]) {
    const { request: original } = library;
    const hold: Request = function replaygroundRequest(this: unknown, ...args) {
      const held = current()?.hold;
      if (held === undefined) return original.apply(this, args);
      const [first, second, third] = args;
      const isAddress = typeof first === 'string' || first instanceof URL;
      const options = ((isAddress ? second : first) ?? {}) as http.RequestOptions;
      const callback = [first, second, third].find((value) => typeof value === 'function');
      const scheme = options.protocol ?? ((library as unknown) === https ? 'https:' : 'http:');
      const url = isAddress
        ? new URL(first)
        : new URL(
            options.path ?? '/',
            `${scheme}//${options.hostname ?? options.host ?? 'localhost'}${options.port ? `:${options.port}` : ''}`,
          );
      const method = (options.method ?? 'GET').toUpperCase();
      const response = takeAnswer(held, method, url);
      const id = String(answers.size + Math.random());
      if (response !== undefined) answers.set(id, response);
      const { agent: _, socketPath: __, ...rest } = options;
      isAnswering = true;
      const outgoing = plainRequest(
        {
          ...rest,
          createConnection: answerLocally as unknown as http.RequestOptions['createConnection'],
          host: url.hostname,
          hostname: url.hostname,
          method,
          path: url.pathname + url.search,
          port: url.port || null,
          protocol: 'http:',
        } as http.RequestOptions,
        callback as (response: IncomingMessage) => void,
      );
      isAnswering = false;
      outgoing.setHeader(ANSWER_HEADER, id);
      addresses.set(outgoing, url);
      if (response === undefined) {
        const error = noAnswer(url);
        const note = begin<Outgoing, number>(
          'fetch',
          { headers: [], method, received: new Chunks(), sent: new Chunks(), url: url.href },
          packOutgoing,
        );
        note.held = true;
        fail(note, error);
        outgoing.destroy(error);
      }
      return outgoing;
    };
    library.request = hold;
    library.get = function replaygroundGet(this: unknown, ...args) {
      const outgoing = library.request.apply(this, args);
      outgoing.end();
      return outgoing;
    };
  }
  syncBuiltinESMExports();
}

/** Libraries that call out through `node:http`, such as axios. */
export function watchHttpClient(): void {
  const open = new WeakMap<object, Note<Outgoing, number>>();
  subscribe('http.client.request.start', (message) => {
    if (!isRecording() || current() === undefined) return;
    const { request } = message as { readonly request: ClientRequest };
    const address = addresses.get(request);
    if (current()?.hold !== undefined && address === undefined) return;
    const note = begin<Outgoing, number>(
      'fetch',
      {
        headers: [],
        method: request.method,
        received: new Chunks(),
        sent: new Chunks(),
        url:
          address?.href ??
          `${request.protocol}//${request.getHeader('host')?.toString() ?? request.host}${request.path}`,
      },
      packOutgoing,
    );
    note.held = address !== undefined;
    open.set(request, note);
  });
  subscribe('http.client.response.finish', (message) => {
    const { request, response } = message as {
      readonly request: ClientRequest;
      readonly response: IncomingMessage;
    };
    const note = open.get(request);
    if (note === undefined) return;
    note.source.headers = response.rawHeaders;
    const code = response.statusCode ?? 0;
    const finish = (): void => {
      // The service left before its answer was complete.
      if (response.errored) fail(note, response.errored, code);
      else if (code >= 400) fail(note, `It answered ${code}`, code);
      else succeed(note, code);
    };
    // Node hands every part of the answer to this method, whoever reads it later.
    const { push } = response;
    response.push = function replaygroundPush(chunk: unknown, encoding?: BufferEncoding) {
      if (chunk === null) finish();
      else note.source.received?.add(chunk);
      return push.call(this, chunk, encoding);
    };
    response.on('close', finish);
  });
  subscribe('http.client.request.error', (message) => {
    const { request, error } = message as {
      readonly request: ClientRequest;
      readonly error: unknown;
    };
    const note = open.get(request);
    if (note !== undefined) fail(note, error);
  });
}
