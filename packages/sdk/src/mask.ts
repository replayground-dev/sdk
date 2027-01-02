// Finds secrets by name and by shape. Importing this file has no effect on the app.
import { inspect } from 'node:util';

export const HIDDEN = '[masked]';
const MAX_TEXT = 20_000;
/** Anywhere in a name, such as `user_password_hash` or `x-api-key`. Read after `words`. */
const SECRET_KEY =
  /password|passwd|secret|token|authorization|cookie|credential|signature|api_?key|private_?key|access_?key|card_?number|session_?id|(?:^|_)(?:pass(?:phrase|code)?s?|passport|pwds?|jwts?|bearer|t?otps?|sids?|cvc|cvv|ssn)(?:_|$)|[a-z]pass$/u;
/** Only as the last word. `session_count` and `auth_provider` explain things. */
const SECRET_LAST = /(?:^|_)(?:pins?|auth|sessions?|sig)$/u;
const CODE_NAMES =
  'verif[a-z]{0,10}|mfa|2fa|two_factor|recovery|security|backup|auth[a-z]{0,12}|login|sign_?in|one_?time|confirm[a-z]{0,6}|reset|access|invite|invitation|magic|sms|pin|email|device';
/** Codes that let someone in. Other codes, such as `country_code`, stay. */
const SECRET_CODE = new RegExp(`(?:^|_)(?:${CODE_NAMES})_?codes?$`, 'u');
/** When a token ends is often the reason of a failure. */
const IS_TIME = /_at$/u;
/** `verificationCode` and `Verification-Code` both become `verification_code`. */
const words = (name: string): string =>
  name
    .slice(0, 200)
    .replace(/([a-z\d])([A-Z])/gu, '$1_$2')
    .replace(/[^a-z\d]+/giu, '_')
    .toLowerCase();
// These run on text of any size that a stranger may have written, so each one has either a
// fixed length or a single place to start in a run of letters. Otherwise the time would grow
// with the square of the text.
const SECRET_IN_URL =
  /([?&#](?:(?:amp|#?38|#?x26);)?)([^=&#?\s"'(){};]{0,64}(?:token|secret|key|code|signature|password|auth|otp|state|session|jwt)[^=&#?\s"'(){};]{0,64})=([^&#\s"'<>]+)/giu;
const SHORT_SECRET_IN_URL = /([?&#](?:[\w.-]{0,40}[_.-])?(?:sig|pwd|pass|sid|pin)=)[^&#\s"'<>]+/giu;
/** The key of a table or a list, such as `primaryKey=id`. It opens nothing. */
const PLAIN_KEY =
  /^(?:primary|foreign|unique|sort|order|group|partition|parent|row|column|field)_keys?$/u;
/** The user name stays readable: it often explains the failure. */
const PASSWORD_IN_URL = /\b(https?:\/\/[^\s:/@]{0,200}:)[^\s/@]{1,500}(?=@)/giu;
/** Addresses of databases often have a password that should have been escaped, but was not. */
const PASSWORD_IN_DATABASE_URL =
  /\b((?!https?:)[a-z][a-z\d+.-]{0,30}:\/\/[^\s:/@]{0,200}:)[^\s"'<>`]{1,120}(?=@)/giu;
const SECRET_TEXT: readonly RegExp[] = [
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/gu,
  /(?<![\w-])eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/gu,
  /\b(?:sk|pk|rk|whsec|polar|ghp|gho|ghs|ghu|ghr|github_pat|glpat|xox[abeprs]|xapp|npm|shpat)[-_][\w-]{16,}/gu,
  // Without a digit, these are ordinary names such as `resolve_everything_here`.
  /\bre_(?=[\w-]{0,40}\d)[\w-]{16,}/gu,
  /\b(?:AIza|AKIA|ASIA)[\w-]{16,}/gu,
  /\b(?:Bearer|Basic)\s{1,10}[\w.~+/=-]{8,}/giu,
  /\bSG\.[\w-]{16,}\.[\w-]{16,}/gu,
  /\bGOCSPX-[\w-]{20,}/gu,
  /\bya29\.[\w-]{20,}/gu,
  /\bhf_[a-z\d]{30,}/giu,
  /\$(?:2[aby]|argon2(?:id|i|d)?|scrypt)\$[^\s"']+/gu,
];
/** Terminals get colors, which stand between a name and its value. */
const COLOR = String.raw`(?:\u001b\[[\d;]{0,10}m)*`;
const QUOTED = String.raw`"(?:[^"\\]|\\[\s\S])*(?:"|$)|'(?:[^'\\]|\\[\s\S])*(?:'|$)`;
/** JSON inside JSON has backslashes before its quotes. Such a value ends at the same kind of quote. */
const ESCAPED = String.raw`(?<slashes>\\{1,8})"[\s\S]*?(?:(?<!\\)\k<slashes>"|$)`;
const SEPARATOR = String.raw`\\{0,8}["'\x60]?${COLOR}\s{0,100}(?:=>|[=:])\s{0,100}${COLOR}`;
const escaped = (name: string): string => name.replace(/[\\^$.*+?()[\]{}|/-]/gu, '\\$&');
/** `password=hunter2`, `"apiKey": "abc"` and `token: abc` inside a log line or message. */
const namedSecret = (names: readonly string[]): RegExp =>
  new RegExp(
    String.raw`(?<![\w-])([\w-]*(?:(?:password|passwd|pwd|passphrase|secret|token|jwt|api[-_]?key|private[-_]?key|access[-_]?key|authorization|cookie|credentials?|session[-_]?id|otp|cvc|cvv|(?:${CODE_NAMES.replaceAll('_?', '[-_]?')})[-_]?codes?)(?:[-_]?hash)?|(?:pass|sid)(?==)${names.map((name) => `|${escaped(name)}`).join('')})${SEPARATOR})(?!\$\d+\b)(${ESCAPED}|${QUOTED}|[^\s,;&"'()[\]{}\u001b]+)`,
    'giu',
  );
let named = namedSecret([]);
/** These have several parts, so all that follows on the line belongs to them. */
const WHOLE_LINE = new RegExp(
  String.raw`(?<![\w-])((?:proxy-)?authorization|(?:set-)?cookies?)(${COLOR}\s{0,100}[=:]\s{0,100}${COLOR})(?!["'\s])[^\r\n]+`,
  'giu',
);
/** Drizzle adds the values of a query to its errors, and to its log lines. */
const DRIZZLE_LOG = /( -- params: )\[[^\n]*/gu;
const DRIZZLE_ERROR = /^(params: ?)[^\n]*(?:\n(?!\s+at )[^\n]*)*/gmu;
const CARD = /\b(?:\d[ -]?){12,18}\d\b/gu;
/** Long values with no spaces that mix letters and digits, such as session ids and hashes. */
const RANDOM_VALUE = /^(?=.*\d)(?=.*[a-z])[\w+/=.:~-]{32,}$/iu;
const TIME = /^\d{4}-\d\d-\d\d[T_ ]?[\d:.]{0,18}(?:Z|[+-]\d\d(?::?\d\d){0,2})?$/iu;
const PATH_START = /^(?:~|\.{1,2}|[a-z]:)?[\\/]/iu;
/** An AWS secret key has no name around it that would give it away, only its length and mix. */
const AWS_SECRET = /(?<![\w/+=-])[a-z\d/+]{40}(?![\w/+=-])/giu;
function isMixed(text: string): boolean {
  let changes = 0;
  const kind = (char: string): number =>
    /[a-z]/u.test(char) ? 0 : /[A-Z]/u.test(char) ? 1 : /\d/u.test(char) ? 2 : 3;
  for (let index = 1; index < text.length; index += 1)
    if (kind(text[index] ?? '') !== kind(text[index - 1] ?? '')) changes += 1;
  // Words, paths and hashes change much less often than a random mix of cases and digits.
  return changes >= 14 && /[a-z]/u.test(text) && /[A-Z]/u.test(text);
}
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;

function isCard(text: string): boolean {
  const digits = text.replace(/\D/gu, '');
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    const digit = Number(digits[digits.length - 1 - index]);
    const doubled = index % 2 === 1 ? digit * 2 : digit;
    sum += doubled > 9 ? doubled - 9 : doubled;
  }
  return (
    digits.length >= 13 &&
    // Other first digits belong to times in milliseconds and to dates, not to cards.
    /^(?:[3-6]|2[2-7])/u.test(digits) &&
    !/\d{4}-\d\d-\d\d/u.test(text) &&
    !/^(\d)\1+$/u.test(digits) &&
    sum % 10 === 0
  );
}

let extraNames: ReadonlySet<string> = new Set();
const CACHE_SIZE = 4000;
const CACHED_LENGTH = 300;
const cache = new Map<string, string>();
const forgetters = [(): void => cache.clear()];
/** For everything that keeps what it masked, because the names may change later. */
export const onNewNames = (forget: () => void): void => void forgetters.push(forget);
export const setMaskedNames = (names: readonly string[]): void => {
  const given = names.map((name) => name.trim()).filter((name) => name !== '');
  extraNames = new Set(given.map(words));
  named = namedSecret(given);
  for (const forget of forgetters) forget();
};
export function isSecretName(name: string): boolean {
  const own = words(name);
  if (extraNames.has(own)) return true;
  return (
    !IS_TIME.test(own) && (SECRET_KEY.test(own) || SECRET_LAST.test(own) || SECRET_CODE.test(own))
  );
}
/** A bare `code` may be a country, an error or a way in. Its value tells which. */
export const isCodeName = (name: string): boolean => /^codes?$/iu.test(name);
export const isLoginCode = (value: unknown): boolean =>
  /^(?:\d{4,8}|(?=[^\d]*\d)(?=[^a-z]*[a-z])[\w.~/-]{6,})$/iu.test(String(value));
/** `token_id` and `sessionId` may point at a row. A UUID in such a field is not hidden. */
export const isIdName = (name: string): boolean => {
  const own = words(name);
  return own.endsWith('_id') && !extraNames.has(own);
};
export const isUuid = (value: unknown): boolean => UUID.test(String(value));
const isPlainId = (name: string, value: unknown): boolean => isIdName(name) && isUuid(value);
const isSecretField = (name: string, value: unknown): boolean =>
  (isSecretName(name) && !isPlainId(name, value)) || (isCodeName(name) && isLoginCode(value));

/** Every pattern above needs one of these. Most text has none, so one look settles it. */
const MAYBE_SECRET =
  /[?&#=:/$]|\d(?:[ -]?\d){12}|eyJ|-----BEGIN|bearer\s|basic\s|SG\.|ya29\.|GOCSPX|hf_|[a-z\d+]{40}|\b(?:sk|pk|rk|whsec|polar|gh[porsu]|github|glpat|xox|xapp|re|npm|shpat|aiza|akia|asia)[-_\w]/iu;

const SLUG = /^(?:[a-z]+|\d+)(?:[-_.](?:[a-z]+|\d+))+$/iu;
const FILE = /\.[a-z]{1,5}(?::\d+)*$/iu;
/** A part of a path that no person would type, such as the token of an invite. */
const isToken = (part: string): boolean =>
  part.length >= 24 &&
  !TIME.test(part) &&
  /^[\w.~:-]+$/u.test(part) &&
  /\d/u.test(part) &&
  /[a-z]/iu.test(part) &&
  !UUID.test(part) &&
  // The usual id of a MongoDB document, and titles made into addresses.
  !/^[\da-f]{24}$/u.test(part) &&
  !SLUG.test(part) &&
  !FILE.test(part);
/** What follows one of these lets someone in, unless it is an ordinary word. */
const OPENS =
  /^(?:[a-z]{1,20}[-_])?(?:tokens?|resets?|invit(?:e|es|ation|ations)|verif(?:y|ication)|magic|confirm(?:ation)?|activat(?:e|ion)|unsubscribe|otp|recover(?:y)?)(?:[-_][a-z]{1,20})?$/iu;
const isShortToken = (part: string): boolean =>
  /^[\w.~-]{6,}$/u.test(part) && (/\d/u.test(part) || /[a-z][A-Z]/u.test(part)) && !FILE.test(part);
function maskPath(address: string): string {
  const parts = address.split(/([/?#&=])/u);
  return parts
    .map((part, index) =>
      isToken(part) ||
      (index > 1 &&
        parts[index - 1] === '/' &&
        OPENS.test(parts[index - 2] ?? '') &&
        isShortToken(part))
        ? HIDDEN
        : part,
    )
    .join('');
}
const isRandom = (text: string): boolean =>
  RANDOM_VALUE.test(text) && !UUID.test(text) && !TIME.test(text) && !isFilePath(text);
/** Each part between the slashes has to look like the name of a file or folder. */
function isFilePath(text: string): boolean {
  if (!text.includes('/') && !text.includes('\\')) return false;
  if (!PATH_START.test(text) && !FILE.test(text)) return false;
  const parts = text.split(/[\\/]/u).filter((part) => !UUID.test(part));
  // Random text has no dots, so with an extension each name is looked at alone.
  const texts = FILE.test(text) ? parts : [parts.join('/')];
  return !texts.some(isMixed) && !parts.some(isToken);
}
const FILE_NAME = /(?:^|_)(?:(?:file|folder|dir|directory|storage|upload)_)(?:path|name)$/u;
/** Uploads often have random names. An address that lets someone in is not one of them. */
const isNamedPath = (name: string, value: string): boolean =>
  FILE_NAME.test(words(name)) &&
  /[\\/]/u.test(value) &&
  !/[?#&=]|:\/\//u.test(value) &&
  !value.split(/[\\/]/u).some((part) => OPENS.test(part));
/** Whole addresses, and paths that stand alone. */
const ADDRESS = /(?:\bhttps?:\/|(?<![\w.~:/%<-]))\/[^\s"'<>`]+/giu;

/** Stands for an equals sign with the name of a column after it. No other text has this letter. */
const COMPARED = '\ue000';
/** Everything in SQL that may hold an equals sign of its own. What opens without an end comes last. */
const SQL_PART =
  /--[^\n]*|\/\*[\s\S]*?\*\/|(?<![\w$])e'(?:[^'\\]|\\[\s\S]|'')*'|'(?:[^']|'')*'|(?<![\w$])\$([a-z_]\w*)?\$[\s\S]*?\$\1\$|"(?:[^"]|"")*"|(?<![<>!:=])=(?![>=])|['"]|\/\*|(?<![\w$])\$(?:[a-z_]\w*)?\$/giu;
const SQL_PART_MYSQL =
  /--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^'\\]|\\[\s\S]|'')*'|"(?:[^"\\]|\\[\s\S]|"")*"|`[^`]*`|(?<![<>!:=])=(?![>=])|['"`]|\/\*/gu;
/** `b.token`, `"b"."token"`, `lower(` and `null`. A lone word may be a value without its quotes. */
const SQL_NAME =
  /\s{0,20}(?:(?:[a-z_][\w$]{0,80}|"[^"\n]{1,80}"|`[^`\n]{1,80}`)\.[a-z_"`]|[a-z_][\w$]{0,80}\s?\(|(?:null|default|true|false)\b)/iuy;
/**
 * SQL names columns where other text has values, as in `a.session_id = b.session_id`. Those equals
 * signs are marked here, so that the name after one is not hidden. The text keeps its length.
 * When it is not certain where a text in it ends, nothing is marked.
 */
export function markColumns(sql: string, isMysql: boolean): string {
  if (sql.includes(COMPARED)) return sql;
  const places: number[] = [];
  for (const { 0: part, index } of sql.matchAll(isMysql ? SQL_PART_MYSQL : SQL_PART)) {
    if (part === '=') {
      SQL_NAME.lastIndex = index + 1;
      // In MySQL, double quotes hold a text.
      if (SQL_NAME.test(sql) && !(isMysql && /^\s*"/u.test(sql.slice(index + 1, index + 22))))
        places.push(index);
      continue;
    }
    const isUnsure =
      /^(?:['"`]|\/\*|\$\w*\$)$/u.test(part) ||
      (part.startsWith('/*') && part.includes('/*', 2)) ||
      (!isMysql && part.startsWith("'") && part.includes('\\')) ||
      (isMysql && /^--\S/u.test(part));
    if (isUnsure) return sql;
  }
  let marked = '';
  let end = 0;
  for (const place of places) {
    marked += sql.slice(end, place) + COMPARED;
    end = place + 1;
  }
  return marked + sql.slice(end);
}
export const unmarkColumns = (sql: string): string => sql.replaceAll(COMPARED, '=');

function replaceSecrets(text: string): string {
  let masked = text
    .replace(SECRET_IN_URL, (match, start: string, name: string, value: string) =>
      isPlainId(name, value) || (PLAIN_KEY.test(words(name)) && !extraNames.has(words(name)))
        ? match
        : `${start}${name}=${HIDDEN}`,
    )
    .replace(SHORT_SECRET_IN_URL, `$1${HIDDEN}`)
    .replace(PASSWORD_IN_URL, `$1${HIDDEN}`)
    .replace(PASSWORD_IN_DATABASE_URL, `$1${HIDDEN}`);
  for (const pattern of SECRET_TEXT) masked = masked.replace(pattern, HIDDEN);
  masked = masked
    .replace(ADDRESS, maskPath)
    .replace(WHOLE_LINE, `$1$2${HIDDEN}`)
    .replace(named, (match, start: string, value: string) => {
      const name = /^[\w-]+/u.exec(start)?.[0] ?? '';
      const isKept = isPlainId(name, value.replaceAll(/["']/gu, ''));
      return isKept ? match : `${start}${HIDDEN}`;
    })
    .replace(AWS_SECRET, (match) => (isMixed(match) ? HIDDEN : match))
    .replace(DRIZZLE_LOG, `$1${HIDDEN}`);
  if (masked.includes('Failed query')) masked = masked.replace(DRIZZLE_ERROR, `$1${HIDDEN}`);
  return masked.replace(CARD, (match) => (isCard(match) ? HIDDEN : match));
}

export function maskText(text: string): string {
  if (text.length < 5 || !MAYBE_SECRET.test(text)) return text;
  if (text.length > CACHED_LENGTH) return replaceSecrets(text);
  // Headers, addresses and titles repeat with every request.
  const known = cache.get(text);
  if (known !== undefined) return known;
  if (cache.size >= CACHE_SIZE) cache.clear();
  const masked = replaceSecrets(text);
  cache.set(text, masked);
  return masked;
}

/** For JSON that was cut off, which still has whole `"name": value` pairs in it. */
const maskPairs = (text: string): string =>
  text.replace(
    /"([^"]{1,80})"\s{0,20}:\s{0,20}(?:"((?:[^"\\]|\\[\s\S])*)"?|(-?\d[\d.eE+-]{0,40}))/gu,
    (match, key: string, quoted: string | undefined, number: string | undefined) =>
      isSecretField(key, quoted ?? number) ? `"${key}":"${HIDDEN}"` : match,
  );

export function maskValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  if (value instanceof Uint8Array) return `${value.byteLength} bytes`;
  if (typeof value === 'object') return maskJson(value).slice(0, 2000);
  const text = String(value);
  if (isRandom(text)) return HIDDEN;
  const start = text.trimStart()[0];
  if (start === '{' || start === '[') {
    try {
      return maskJson(JSON.parse(text)).slice(0, 2000);
    } catch {
      return maskPairs(maskText(text)).slice(0, 2000);
    }
  }
  return maskText(text).slice(0, 2000);
}

/** `ECONNREFUSED` and `23505` say what went wrong, and stand next to a message. */
const isError = (holder: unknown): boolean =>
  typeof holder === 'object' &&
  holder !== null &&
  ['message', 'severity', 'errno', 'error', 'detail', 'stack'].some((key) => key in holder);
function maskField(this: unknown, key: string, value: unknown): unknown {
  if (key !== '' && value !== null && typeof value !== 'boolean') {
    if (isSecretName(key) && !isPlainId(key, value)) return HIDDEN;
    if (isCodeName(key) && !isError(this)) {
      if (Array.isArray(value) ? value.some(isLoginCode) : isLoginCode(value)) return HIDDEN;
    }
  }
  if (typeof value !== 'string') return value;
  if (isNamedPath(key, value))
    return SECRET_TEXT.some((pattern) => value.search(pattern) !== -1) ? HIDDEN : value;
  return isRandom(value) ? HIDDEN : maskInner(value);
}
/** Text in a field is often JSON itself, such as the body of a webhook. */
function maskInner(text: string): string {
  if (!/^\s{0,20}[[{]/u.test(text)) return maskText(text);
  try {
    const value: unknown = JSON.parse(text);
    const masked = JSON.stringify(value, maskField);
    return masked === JSON.stringify(value) ? maskText(text) : masked;
  } catch {
    return maskPairs(maskText(text));
  }
}
/** The same value with every secret replaced. It has to be plain JSON. */
export const maskFields = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, maskField) ?? 'null');

/** Formatted JSON with every secret replaced. */
export function maskJson(value: unknown): string {
  try {
    const formatted = JSON.stringify(value, maskField, 2);
    return (formatted ?? '').slice(0, MAX_TEXT);
  } catch {
    return maskText(inspect(value)).slice(0, MAX_TEXT);
  }
}

/** One field of a form. The last one may have been cut off, and is hidden all the same. */
function maskPart(part: string): string {
  const start = part.indexOf('\r\n\r\n');
  if (start === -1) return part;
  const head = part.slice(0, start + 4);
  const name = /name="([^"]{0,200})"/u.exec(head)?.[1] ?? '';
  const value = part.slice(start + 4);
  return `${head}${isSecretField(name, value.trim()) ? HIDDEN : maskValue(value)}`;
}

const FORM = /^[\w.%+[\]-]{1,100}=[^\s&=]*(?:&[\w.%+[\]-]{1,100}=[^\s&=]*)*$/u;
const PARTS = /^--[^\r\n]{1,200}\r\ncontent-disposition: form-data/iu;
export function maskBody(body: string, contentType: string): string {
  if (body === '') return '';
  if (/json/iu.test(contentType) || /^\s*[[{]/u.test(body)) {
    try {
      return maskJson(JSON.parse(body));
    } catch {
      // Cut off or not JSON. Masked as text below.
    }
  }
  // Outgoing calls come without their content type, so these two are also known by their look.
  if (
    /x-www-form-urlencoded/iu.test(contentType) ||
    (contentType === '' && /=[^&]/u.test(body) && FORM.test(body))
  ) {
    return [...new URLSearchParams(body)]
      .map(([key, value]) => `${key} = ${isSecretField(key, value) ? HIDDEN : maskValue(value)}`)
      .join('\n')
      .slice(0, MAX_TEXT);
  }
  if (/multipart\/form-data/iu.test(contentType) || PARTS.test(body)) {
    return body.split('\r\n--').map(maskPart).join('\r\n--').slice(0, MAX_TEXT);
  }
  // A cut-off JSON body still has "password":"..." pairs in it.
  return maskPairs(maskText(body)).slice(0, MAX_TEXT);
}

export function maskHeaders(headers: Readonly<Record<string, unknown>>): Record<string, string> {
  const masked: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const text = Array.isArray(value) ? value.join(', ') : String(value);
    masked[name] =
      isSecretName(name) || /[-_](?:key|auth|sig)$/iu.test(name) ? HIDDEN : maskValue(text);
  }
  return masked;
}

/** An address or a path, without the secrets in its query and its path. */
export const maskUrl = (address: string): string => maskPath(maskText(address));

/** Links in an email usually carry a sign-in or invite token. */
export const maskHtml = (html: string): string => maskText(html.slice(0, 500_000));
