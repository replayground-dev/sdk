import { begin, fail, isIdle, succeed } from '../notes.js';

interface Message {
  readonly from?: unknown;
  readonly to?: unknown;
  readonly subject?: unknown;
  readonly html?: unknown;
  readonly text?: unknown;
  /** A whole message that the app or another library already wrote. */
  readonly raw?: unknown;
  readonly envelope?: unknown;
}
type Callback = (error: unknown, info: unknown) => void;
interface Mailer {
  sendMail(message: Message, callback?: Callback | null): unknown;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
function address(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(address).filter(Boolean).join(', ');
  const { name, address: email } = (value ?? {}) as {
    readonly name?: unknown;
    readonly address?: unknown;
  };
  return typeof name === 'string' && name !== '' ? `${name} <${text(email)}>` : text(email);
}
/** Apps often send one message object to many people, and change it in between. */
const keep = ({ envelope, from, html, raw, subject, text: plain, to }: Message): Message => ({
  envelope,
  from,
  html,
  raw,
  subject,
  text: plain,
  to: Array.isArray(to) ? [...(to as unknown[])] : to,
});
const MAX_RAW = 200_000;
const MAX_PARTS = 20;
const decoded = (bytes: Buffer, charset = 'utf-8'): string => {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return bytes.toString();
  }
};
const fromQuoted = (said: string): Buffer =>
  Buffer.from(
    said
      .replaceAll(/=[ \t]*\r?\n/gu, '')
      .replaceAll(/=([\da-f]{2})/giu, (_, code: string) => String.fromCharCode(parseInt(code, 16))),
    'latin1',
  );
/** `=?utf-8?B?…?=` in a header. */
const readable = (header: string | undefined): string | undefined =>
  header
    ?.replaceAll(/\?=\s+=\?/gu, '?==?')
    .replaceAll(
      /=\?([\w-]{1,40})(?:\*[\w-]{1,20})?\?([bq])\?([^?\s]*)\?=/giu,
      (_, charset: string, kind: string, said: string) =>
        decoded(
          /b/iu.test(kind) ? Buffer.from(said, 'base64') : fromQuoted(said.replaceAll('_', ' ')),
          charset,
        ),
    );
function split(all: string): {
  readonly body: string;
  readonly header: (name: string) => string | undefined;
} {
  const end = /\r?\n\r?\n/u.exec(all);
  const head = end === null ? all : all.slice(0, end.index);
  // A long header goes on in the next line, after a space.
  const lines = head.replaceAll(/\r?\n[ \t]+/gu, ' ').split(/\r?\n/u);
  return {
    body: end === null ? '' : all.slice(end.index + end[0].length),
    header: (name) =>
      lines
        .find((line) => line.toLowerCase().startsWith(`${name}:`))
        ?.slice(name.length + 1)
        .trim(),
  };
}
/**
 * The text of a message or of one of its parts. It has to be decoded here, because nothing could
 * find a secret in base64. What cannot be decoded is left out.
 */
function readPart(all: string, depth = 0): Pick<Message, 'html' | 'text'> {
  const { body, header } = split(all);
  const type = header('content-type') ?? 'text/plain';
  if (/^multipart\//iu.test(type)) {
    const [, quoted, plain] = /boundary=(?:"([^"]{1,200})"|([^\s;]{1,200}))/iu.exec(type) ?? [];
    const boundary = quoted ?? plain;
    if (boundary === undefined || depth > 4) return {};
    return body
      .split(`--${boundary}`)
      .slice(1, MAX_PARTS)
      .filter((part) => !part.startsWith('--'))
      .map((part) => readPart(part.replace(/^[ \t]*\r?\n/u, ''), depth + 1))
      .reduce((known, part) => ({ ...part, ...known }), {});
  }
  const isHtml = /^text\/html/iu.test(type);
  if (
    (!isHtml && !/^text\/plain/iu.test(type)) ||
    /^attachment/iu.test(header('content-disposition') ?? '')
  )
    return {};
  const encoding = (header('content-transfer-encoding') ?? '8bit').toLowerCase();
  const charset = /charset="?([\w-]{1,40})/iu.exec(type)?.[1];
  const said =
    encoding === 'base64'
      ? decoded(Buffer.from(body, 'base64'), charset)
      : encoding === 'quoted-printable'
        ? decoded(fromQuoted(body), charset)
        : /^(?:7bit|8bit|binary)$/u.test(encoding)
          ? body
          : undefined;
  if (said === undefined) return {};
  return isHtml ? { html: said } : { text: said };
}
/** The headers and the body of a message that is already written. */
export function readRaw(raw: unknown): Message {
  const content = (raw as { readonly content?: unknown } | undefined)?.content ?? raw;
  if (typeof content !== 'string' && !Buffer.isBuffer(content)) return {};
  const all = (
    typeof content === 'string' ? content : content.subarray(0, MAX_RAW).toString()
  ).slice(0, MAX_RAW);
  const { header } = split(all);
  return {
    ...readPart(all),
    from: readable(header('from')),
    subject: readable(header('subject')),
    to: readable(header('to')),
  };
}
function pack(message: Message): unknown[] {
  const written = message.raw === undefined ? {} : readRaw(message.raw);
  const envelope = (message.envelope ?? {}) as Message;
  return [
    address(message.from ?? written.from ?? envelope.from),
    address(message.to ?? written.to ?? envelope.to),
    text(message.subject ?? written.subject),
    text(message.html ?? written.html),
    text(message.text ?? written.text),
  ];
}

export function watchNodemailer(library: { readonly prototype: Mailer }): void {
  const { sendMail } = library.prototype;
  library.prototype.sendMail = function replaygroundSend(message, callback) {
    if (isIdle()) return sendMail.call(this, message, callback);
    const note = begin('email', keep(message ?? {}), pack);
    if (note.hold !== undefined) {
      note.held = true;
      const info = {
        accepted: [],
        envelope: {},
        messageId: '<held@replayground>',
        rejected: [],
        response: '250 held',
      };
      succeed(note);
      if (typeof callback !== 'function') return Promise.resolve(info);
      setImmediate(callback, null, info);
      return undefined;
    }
    const watch =
      (done: Callback): Callback =>
      (error, info) => {
        if (error) fail(note, error);
        else succeed(note);
        done(error, info);
      };
    if (typeof callback === 'function') return sendMail.call(this, message, watch(callback));
    // Nodemailer builds its own promise in the same way when it gets no callback.
    return new Promise((resolve, reject) => {
      sendMail.call(
        this,
        message,
        watch((error, info) => (error ? reject(error as Error) : resolve(info))),
      );
    });
  };
}
