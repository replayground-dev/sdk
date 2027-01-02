// Turns a packed note into the step the window shows. Runs on the background thread.
import { stripVTControlCharacters } from 'node:util';
import {
  brotliDecompressSync,
  constants,
  gunzipSync,
  inflateSync,
  zstdDecompressSync,
} from 'node:zlib';
import {
  CLICK_COOKIE,
  REPLAY_HEADER,
  type CapturedError,
  type Detail,
  type JobRef,
  type Layer,
  type LogLine,
  type StepEvent,
} from '@replayground/protocol';
import {
  maskBody,
  maskHeaders,
  maskHtml,
  maskJson,
  maskText,
  maskUrl,
  maskValue,
  onNewNames,
} from './mask.js';
import type { PackedError, PackedNote } from './notes.js';
import { readCommand } from './command.js';
import { actionName, webhookTitle } from './titles.js';
import { seal } from './seal.js';
import { describeQuery, fromMysql, maskParams, maskSql, type QueryDescription } from './sql.js';

type Read = Pick<StepEvent, 'kind' | 'layer' | 'title'> & Partial<StepEvent>;
type Reader = (values: readonly unknown[]) => Read;
export interface SealedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[]>>;
  readonly body: string;
  readonly port: number;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
/** Pictures, archives and the like would be pages of boxes. A form with a file is read as a form. */
function decode(value: unknown): string {
  if (!(value instanceof Uint8Array)) return '';
  const isBinary = value.subarray(0, 1000).includes(0) && !(value[0] === 45 && value[1] === 45);
  return isBinary ? 'Binary data' : new TextDecoder().decode(value);
}
/** `/%D7%A9` as the person typed it. What means something in an address stays as it is. */
function readable(path: string): string {
  try {
    return decodeURI(path).replace(/[\p{C}\p{Z}]/gu, encodeURIComponent);
  } catch {
    return path;
  }
}

export function humanName(name: string): string {
  const words = name
    .replace(/([a-z\d])([A-Z])/gu, '$1 $2')
    .replace(/[-_.:/]+/gu, ' ')
    .trim()
    .toLowerCase();
  return words === '' ? 'Job' : words.charAt(0).toUpperCase() + words.slice(1);
}

/** Where a Next.js app may be. The project's root is not always the folder it runs in. */
const cwd = process.cwd();
const folders = [cwd, process.env['REPLAYGROUND_ROOT'] ?? process.cwd()];

/** SQL repeats, so each distinct text is described once. */
const described = new Map<string, QueryDescription & { readonly sql: string }>();
onNewNames(() => described.clear());
function describe(sql: string, isMysql: boolean): QueryDescription & { readonly sql: string } {
  const key = isMysql ? `mysql ${sql}` : sql;
  const known = described.get(key);
  if (known !== undefined) return known;
  if (described.size > 2000) described.clear();
  const query = describeQuery(isMysql ? fromMysql(sql) : sql);
  // A title that is the SQL itself has to look like it.
  const title = isMysql ? query.title.replaceAll(/\$\d+/gu, '?') : query.title;
  const result = { ...query, sql: maskSql(sql, isMysql), title };
  described.set(key, result);
  return result;
}

function clicked(cookie: unknown): string | undefined {
  const match = new RegExp(`(?:^|;\\s*)${CLICK_COOKIE}=([^;]*)`, 'u').exec(text(cookie))?.[1];
  try {
    return match === undefined
      ? undefined
      : maskText(decodeURIComponent(match)).slice(0, 80) || undefined;
  } catch {
    return undefined;
  }
}

function readJson(source: unknown): string {
  try {
    return maskJson(JSON.parse(text(source)));
  } catch {
    return maskText(text(source));
  }
}

/** Of these, Node keeps the first and drops the rest. */
const ONLY_ONE = new Set([
  'authorization',
  'content-length',
  'content-type',
  'from',
  'host',
  'if-modified-since',
  'if-unmodified-since',
  'max-forwards',
  'proxy-authorization',
  'referer',
  'user-agent',
]);
/** The same object that Node makes from the names and values, one after another. */
function requestHeaders(parts: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  const list = parts as readonly string[];
  for (let index = 0; index + 1 < list.length; index += 2) {
    const name = text(list[index]).toLowerCase();
    const value = text(list[index + 1]);
    const before = headers[name];
    if (before === undefined) headers[name] = value;
    else if (!ONLY_ONE.has(name))
      headers[name] = `${before}${name === 'cookie' ? '; ' : ', '}${value}`;
  }
  return headers;
}

function readRequest([
  method,
  url,
  rawHeaders,
  body,
  statusCode,
  port,
  cut,
  isWhole,
]: readonly unknown[]): Read {
  const headers = requestHeaders(rawHeaders);
  const replayId = headers[REPLAY_HEADER];
  delete headers[REPLAY_HEADER];
  const isRead = method === 'GET' || method === 'HEAD';
  const click = isRead ? undefined : clicked(headers['cookie']);
  const shown = maskUrl(text(url));
  const sent = decode(body);
  const payload = maskBody(sent, text(headers['content-type']));
  const path = readable(shown.split('?')[0] ?? '');
  const action = isRead ? undefined : actionName(headers, sent, folders);
  const name =
    action === undefined
      ? isRead
        ? undefined
        : webhookTitle(path, headers, sent)
      : humanName(action);
  const original: SealedRequest = {
    body: body instanceof Uint8Array ? Buffer.from(body).toString('base64') : '',
    headers,
    method: text(method),
    port: Number(port),
    url: text(url),
  };
  return {
    headers: maskHeaders(headers),
    kind: 'request',
    layer: 'web',
    method: text(method),
    title: name ?? `${text(method)} ${path}`,
    url: shown,
    ...(typeof statusCode === 'number' && statusCode > 0 ? { statusCode } : {}),
    ...(payload === '' ? {} : { payload }),
    ...(click === undefined ? {} : { click }),
    ...(typeof replayId === 'string' ? { replayId } : {}),
    // A body that was cut off, or that never arrived in full, cannot be sent again. Without a port,
    // the request would reach another program.
    ...(cut === true || isWhole !== true || typeof port !== 'number'
      ? {}
      : { sealed: seal(original) }),
  };
}

function headerMap(parts: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  const list = Array.isArray(parts) ? (parts as unknown[]) : [];
  for (let index = 0; index + 1 < list.length; index += 2)
    headers[text(list[index]).toLowerCase()] = text(list[index + 1]);
  return headers;
}

/** A small answer may unpack into something that fills the memory. */
const UNPACK = { maxOutputLength: 2 * 1024 * 1024 };
/** Long answers were cut, so what is there has to do. */
const PARTLY = { ...UNPACK, finishFlush: constants.Z_SYNC_FLUSH };
function decompress(bytes: Uint8Array, encoding: string): string {
  try {
    if (encoding === 'gzip') return gunzipSync(bytes, PARTLY).toString('utf8');
    if (encoding === 'br') return brotliDecompressSync(bytes, UNPACK).toString('utf8');
    if (encoding === 'deflate') return inflateSync(bytes, PARTLY).toString('utf8');
    if (encoding === 'zstd') return zstdDecompressSync(bytes, UNPACK).toString('utf8');
    return decode(bytes);
  } catch {
    return '';
  }
}

function readFetch([
  method,
  url,
  sent,
  received,
  statusCode,
  rawHeaders,
]: readonly unknown[]): Read {
  const headers = headerMap(rawHeaders);
  const type = headers['content-type'] ?? '';
  const isText = type === '' || /json|text|xml|urlencoded|javascript/iu.test(type);
  const response =
    received instanceof Uint8Array && isText
      ? maskBody(decompress(received, headers['content-encoding'] ?? ''), type)
      : '';
  const payload = maskBody(decode(sent), '');
  let host = text(url);
  try {
    ({ host } = new URL(host));
  } catch {
    // Kept as the app wrote it.
  }
  delete headers['content-encoding'];
  delete headers['content-length'];
  return {
    headers: maskHeaders(headers),
    kind: 'fetch',
    layer: 'outside',
    method: text(method),
    title: `Called ${host}`,
    url: maskUrl(text(url)),
    ...(typeof statusCode === 'number' ? { statusCode } : {}),
    ...(payload === '' ? {} : { payload }),
    ...(response === '' ? {} : { response }),
  };
}

const READERS: Readonly<Record<string, Reader>> = {
  request: readRequest,
  fetch: readFetch,
  redis: readCommand,
  query([sql, values, rows, system]) {
    const query = describe(text(sql), system === 'mysql');
    const { sql: shown, table, title, write } = query;
    return {
      kind: 'query',
      layer: 'database',
      params: maskParams(values as readonly unknown[], query),
      rows: Number(rows),
      sql: shown,
      title,
      write,
      ...(table === undefined ? {} : { table }),
    };
  },
  enqueue([name, data, job]) {
    return {
      kind: 'enqueue',
      jobName: text(name),
      layer: 'queue',
      payload: readJson(data),
      title: humanName(text(name)),
      ...(job === undefined ? {} : { job: job as JobRef }),
    };
  },
  job([name, data, job, attempt, maxAttempts, retryIn]) {
    return {
      attempt: Number(attempt),
      job: job as JobRef,
      jobName: text(name),
      kind: 'job',
      layer: 'worker',
      maxAttempts: Number(maxAttempts),
      ...(typeof retryIn === 'number' ? { retryAt: retryIn } : {}),
      payload: readJson(data),
      title: humanName(text(name)),
    };
  },
  email([from, to, subject, html, body]) {
    return {
      email: {
        from: text(from),
        html: maskHtml(text(html)),
        subject: maskText(text(subject)),
        text: maskHtml(text(body)),
        to: text(to),
      },
      kind: 'email',
      layer: 'email',
      title: maskText(text(subject)) || 'Email with no subject',
    };
  },
  uncaught: ([isInJob]) => ({
    kind: 'custom',
    layer: isInJob === true ? 'worker' : 'web',
    title: 'Uncaught error',
    uncaught: true,
  }),
  custom([title, data, layer, addon, icon, details, replayId, replay]) {
    return {
      kind: 'custom',
      layer: layer as Layer,
      title: maskText(text(title)).slice(0, 200) || 'Step',
      ...(data === '' ? {} : { payload: readJson(data) }),
      ...(addon === undefined ? {} : { addon: text(addon) }),
      ...(icon === undefined ? {} : { icon: text(icon) }),
      ...(replayId === undefined ? {} : { replayId: text(replayId) }),
      ...(replay === true ? { sealed: seal(text(data)) } : {}),
      ...(Array.isArray(details)
        ? { details: details.slice(0, 50).map((detail) => maskDetail(detail as Detail)) }
        : {}),
    };
  },
};

function maskDetail(detail: Detail): Detail {
  switch (detail.type) {
    case 'text':
      return { text: maskText(String(detail.text)), type: 'text' };
    case 'field':
      return {
        label: String(detail.label),
        type: 'field',
        value: maskHeaders({ [String(detail.label)]: detail.value })[String(detail.label)] ?? '',
      };
    case 'code':
      return {
        // It may be in any language, where a dot does not make a value the name of a column.
        code: maskText(maskSql(String(detail.code))),
        type: 'code',
        ...(detail.language === undefined ? {} : { language: String(detail.language) }),
      };
    default:
      return {
        columns: detail.columns.map(String),
        rows: detail.rows
          .slice(0, 200)
          .map((row) =>
            row.map(
              (cell, index) =>
                maskHeaders({ [String(detail.columns[index])]: cell })[
                  String(detail.columns[index])
                ] ?? '',
            ),
          ),
        type: 'table',
      };
  }
}

export function readError([name, message, stack, code]: PackedError): CapturedError {
  return {
    message: maskText(message).slice(0, 4000),
    name,
    stack: maskText(stack).slice(0, 8000),
    ...(code === '' ? {} : { code }),
  };
}

const NAMED = /(?:^|\s)((?:[A-Z]\w{0,80})?(?:Error|Exception))(?: \[(\w{1,80})\])?: ?(.*)$/u;
/** Frameworks shorten the paths that they print. */
const SHORT_PATH =
  /(\(|\bat (?:async )?)(?!node:|file:|[\w.]+:\/\/|\/|[A-Z]:\\)([^\s():]+:\d+:\d+\)?)$/u;
/** The error inside one entry of the log: a printed stack, or the JSON of loggers such as pino. */
function loggedError(entry: string): PackedError | undefined {
  const plain = stripVTControlCharacters(entry);
  if (plain.startsWith('{')) {
    try {
      const { err, error = err } = JSON.parse(plain) as Record<string, unknown>;
      const { code, message, name, stack, type } = (error ?? {}) as Record<string, unknown>;
      if (typeof message !== 'string' || typeof stack !== 'string') return undefined;
      return [text(type ?? name) || 'Error', message, stack, text(code)];
    } catch {
      return undefined;
    }
  }
  const lines = plain.split('\n');
  const isFrame = (line: string | undefined): boolean => /^\s+at \S/u.test(line ?? '');
  const from = lines.findIndex(isFrame);
  const start = lines.slice(0, Math.max(0, from)).findIndex((line) => NAMED.test(line));
  const named = NAMED.exec(lines[start] ?? '');
  if (named === null) return undefined;
  const name = named[2] ?? named[1] ?? 'Error';
  const message = [named[3] ?? '', ...lines.slice(start + 1, from)].join('\n').trim();
  let end = from;
  while (isFrame(lines[end])) end += 1;
  const frames = lines
    .slice(from, end)
    .map((line) => line.replace(SHORT_PATH, (_, before, path) => `${before}${cwd}/${path}`));
  return [name, message, [`${name}: ${message}`, ...frames].join('\n'), ''];
}
/** What `console.error` makes of an object that is no error, such as `{ status: 400 }`. */
function loggedObject(entry: string): string | undefined {
  const plain = stripVTControlCharacters(entry)
    .trim()
    .replace(/^\u2a2f\s*/u, '');
  // The JSON of a logger has no space after the first bracket, and is often no failure.
  return /^(?:[A-Z]\w* )?\{\s/u.test(plain) ? maskText(plain).slice(0, 1000) : undefined;
}
/** A framework answers 500 and prints why. That says more than the number. */
function whyItAnswered(only: PackedError, logs: readonly unknown[] = []): PackedError | undefined {
  for (let index = logs.length - 1; index >= 2; index -= 3) {
    const found = loggedError(text(logs[index]));
    if (found !== undefined) return found;
  }
  for (let index = logs.length - 1; index >= 2; index -= 3) {
    const found = logs[index - 1] === 'stderr' ? loggedObject(text(logs[index])) : undefined;
    // It may have another reason, so this says what is known and no more.
    if (found !== undefined)
      return [only[0], `${only[1]}, after the app printed ${found}`, only[2], only[3]];
  }
  return undefined;
}

export const stepId = (process: string, id: number): string => `${process}-${id}`;

export function readNote(note: PackedNote, process: string, origin: number): StepEvent | undefined {
  const [id, context, parent, kind, start, end, values, error, logs, held] = note;
  const reader = READERS[kind];
  if (reader === undefined) return undefined;
  const read = reader(values);
  // Drivers look up column types in the catalogue on first use.
  if (read.table?.startsWith('pg_') === true) return undefined;
  const { retryAt, ...rest } = read;
  const isOnlyStatus = kind === 'request' && Number(read.statusCode) >= 500;
  const reason =
    error === undefined || !isOnlyStatus ? error : (whyItAnswered(error, logs) ?? error);
  const lines: LogLine[] = [];
  for (let index = 0; logs !== undefined && index + 2 < logs.length; index += 3) {
    lines.push({
      at: origin + Number(logs[index]),
      stream: logs[index + 1] === 'stderr' ? 'stderr' : 'stdout',
      text: maskText(text(logs[index + 2])).replace(/\n$/u, ''),
    });
  }
  return {
    ...rest,
    ...(retryAt === undefined || error === undefined ? {} : { retryAt: origin + end + retryAt }),
    contextId: stepId(process, context),
    id: stepId(process, id),
    startedAt: origin + start,
    status: end === 0 ? 'running' : error === undefined ? 'ok' : 'failed',
    ...(parent === 0 ? {} : { parentId: stepId(process, parent) }),
    ...(end === 0 ? {} : { endedAt: origin + end }),
    ...(reason === undefined ? {} : { error: readError(reason) }),
    ...(lines.length === 0 ? {} : { logs: lines }),
    ...(held ? { held } : {}),
  };
}

export { maskValue };
