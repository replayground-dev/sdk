import { begin, fail, isIdle, succeed } from '../notes.js';

interface Message {
  readonly from?: unknown;
  readonly to?: unknown;
  readonly subject?: unknown;
  readonly html?: unknown;
  readonly text?: unknown;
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
const keep = ({ from, html, subject, text: plain, to }: Message): Message => ({
  from,
  html,
  subject,
  text: plain,
  to: Array.isArray(to) ? [...(to as unknown[])] : to,
});
const pack = (message: Message): unknown[] => [
  address(message.from),
  address(message.to),
  text(message.subject),
  text(message.html),
  text(message.text),
];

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
