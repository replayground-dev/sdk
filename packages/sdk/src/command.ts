// Describes a Redis command in words. Runs on the background thread.
import type { StepEvent } from '@replayground/protocol';
import { HIDDEN, isSecretName, maskFields, maskText, maskValue } from './mask.js';

/** Reads that start with another word than the ones below. */
const READS =
  /^(?:b?get|mget|getrange|strlen|exists|p?ttl|p?expiretime|type|dump|scan|keys|randomkey|dbsize|echo|ping|time|wait|h(?:get|mget|getall|keys|vals|len|exists|scan|strlen|randfield)|l(?:range|len|index|pos)|s(?:members|card|ismember|mismember|randmember|scan|inter|union|diff|intercard)|z(?:range\w*|rev\w+|score|mscore|card|count|rank|scan|lexcount|inter|union|diff|intercard|randmember)|x(?:len|range|revrange|read|info|pending)|bitcount|bitpos|getbit|pfcount|geo(?:dist|hash|pos|search|radius\w*_ro)|object|memory|ft\.(?:search|aggregate|info)|json\.(?:get|mget|type|strlen|arrlen|objkeys|objlen)|eval_ro|evalsha_ro|fcall_ro|watch|unwatch|subscribe|psubscribe|unsubscribe|punsubscribe)$/u;
const WORDS: Readonly<Record<string, string>> = {
  del: 'Deleted',
  expire: 'Set when it expires:',
  hdel: 'Deleted from',
  hset: 'Saved',
  hmset: 'Saved',
  lpush: 'Added to',
  mset: 'Saved',
  pexpire: 'Set when it expires:',
  psetex: 'Saved',
  publish: 'Published to',
  rpush: 'Added to',
  sadd: 'Added to',
  set: 'Saved',
  setex: 'Saved',
  setnx: 'Saved',
  srem: 'Removed from',
  unlink: 'Deleted',
  xadd: 'Added to',
  zadd: 'Added to',
  zrem: 'Removed from',
};
const ALONE: Readonly<Record<string, string>> = {
  discard: 'Undid the Redis transaction',
  eval: 'Ran a Redis script',
  eval_ro: 'Ran a Redis script',
  evalsha: 'Ran a Redis script',
  evalsha_ro: 'Ran a Redis script',
  exec: 'Saved the Redis transaction',
  ping: 'Checked Redis',
};
/** Each value comes after the name of its field, or after its path in a document. */
const NAMED_VALUES = /^(?:hsetex|xadd|json\.(?:set|mset|merge|strappend|arr(?:append|insert)))$/u;
const LISTS = /^(?:hset|hmset|hsetnx)$/u;
/** `session:<id>`: the part after one of these signs someone in. */
const OPENS_ACCOUNT = /^(?:sess(?:ion)?s?|sid|otps?|invites?|resets?|verif(?:y|ication)|magic)$/iu;

const isSecretPart = (part: string): boolean => isSecretName(part) || OPENS_ACCOUNT.test(part);
function maskKey(key: string): string {
  const parts = key.split(':');
  return parts
    .map((part, index) =>
      index > 0 && isSecretPart(parts[index - 1] ?? '') && !/^\d{1,5}$/u.test(part)
        ? HIDDEN
        : maskValue(part),
    )
    .join(':');
}

const text = (value: unknown): string =>
  typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value);
function maskReply(reply: unknown): string {
  if (typeof reply === 'object' && reply !== null)
    return JSON.stringify(maskFields(reply), null, 2);
  return maskValue(reply);
}

export function readCommand([command, given, reply]: readonly unknown[]): Pick<
  StepEvent,
  'kind' | 'layer' | 'title'
> &
  Partial<StepEvent> {
  const name = text(command);
  const parts = (given as readonly unknown[]).map(text);
  const [key = ''] = parts;
  const isScript = /^(?:eval|fcall)/u.test(name);
  const isAccount = /^(?:config|acl|migrate|sentinel)$/u.test(name);
  // A value takes the secrecy of its key, or of its field in a hash.
  const isSecretKey = key.split(':').some(isSecretPart);
  const shown = parts.map((part, index) => {
    if (isScript) return index === 0 ? 'script' : maskKey(part);
    if (isAccount) return index < 2 ? maskText(part) : HIDDEN;
    if (index === 0 || /^(?:del|unlink|exists|mget|touch|watch)$/u.test(name)) return maskKey(part);
    if (name.startsWith('mset'))
      return index % 2 === 0
        ? maskKey(part)
        : (parts[index - 1] ?? '').split(':').some(isSecretPart)
          ? HIDDEN
          : maskValue(part);
    if (/^match$/iu.test(parts[index - 1] ?? '') && /scan$/u.test(name)) return maskKey(part);
    if (NAMED_VALUES.test(name) && index > 1 && isSecretName(parts[index - 1] ?? '')) return HIDDEN;
    if (LISTS.test(name) && index % 2 === 0)
      return isSecretKey || isSecretName(parts[index - 1] ?? '') ? HIDDEN : maskValue(part);
    if (isSecretKey && !name.startsWith('h') && !READS.test(name) && !/expire/u.test(name))
      return HIDDEN;
    return maskValue(part);
  });
  const isRead = READS.test(name);
  const isHidden =
    isSecretKey || isAccount || (/^hm?get$/u.test(name) && parts.slice(1).some(isSecretName));
  const response =
    reply === undefined || reply === 'QUEUED'
      ? ''
      : isHidden && reply !== null && typeof reply !== 'number' && reply !== 'OK'
        ? HIDDEN
        : name === 'hgetall' && Array.isArray(reply)
          ? maskReply(pairs(reply))
          : maskReply(reply);
  // A scan starts with its place in the list, which says nothing.
  const match = parts.findIndex((part) => part.toLowerCase() === 'match');
  const about = name === 'scan' ? (shown[match + 1] ?? '') : (shown[0] ?? '');
  return {
    kind: 'query',
    layer: 'database',
    sql: [name.toUpperCase(), ...shown.map(quote)].join(' ').slice(0, 20_000),
    title:
      ALONE[name] ??
      (name === 'scan'
        ? `Searched Redis for ${match === -1 ? 'all keys' : about}`.slice(0, 120)
        : about === ''
          ? `Ran ${name.toUpperCase()} in Redis`
          : `${WORDS[name] ?? (isRead ? 'Read' : 'Changed')} ${about}`.slice(0, 120)),
    write: !isRead && name !== 'exec' && name !== 'discard',
    ...(response === '' ? {} : { response }),
  };
}

/** A hash arrives as a flat list. As an object, its fields can be masked by name. */
const pairs = (list: readonly unknown[]): Record<string, unknown> =>
  Object.fromEntries(
    Array.from({ length: Math.floor(list.length / 2) }, (_, index) => [
      text(list[index * 2]),
      list[index * 2 + 1],
    ]),
  );
const quote = (part: string): string =>
  part === '' || /[\s"]/u.test(part) ? JSON.stringify(part) : part;
