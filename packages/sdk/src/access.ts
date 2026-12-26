// How this package and the local server show each other that they belong to the same person.
// Both can read one file in that person's home folder. Neither ever sends what is in it.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const homeFolder = (): string =>
  process.env['REPLAYGROUND_HOME'] ?? join(homedir(), '.replayground');

/** The server writes this file. Without it, the server has never run here. */
export function readAccessKey(): string | undefined {
  try {
    const key = readFileSync(join(homeFolder(), 'access-key'), 'utf8').trim();
    return /^[\da-f]{64}$/iu.test(key) ? key : undefined;
  } catch {
    return undefined;
  }
}

/** The side and the port are part of it, so an answer cannot be passed on to someone else. */
export const prove = (
  key: string,
  side: 'client' | 'server',
  port: number,
  nonce: string,
): string => createHmac('sha256', key).update(`${side}:${port}:${nonce}`).digest('hex');

export function isProof(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false;
  const bytes = Buffer.from(given);
  const wanted = Buffer.from(expected);
  return bytes.length === wanted.length && timingSafeEqual(bytes, wanted);
}
