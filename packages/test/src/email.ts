import { AssertionError } from 'node:assert/strict';
import type { EmailContent } from '@replayground/protocol';

export interface ExpectedEmail {
  readonly to: string;
  readonly subject: string;
  /**
   * Texts that have to appear in the plain text of the email, or in its HTML without the tags
   * when it has no plain text. Differences in white space do not count.
   */
  readonly contains?: readonly string[];
}

const NAMED: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: ' ',
  quot: '"',
};
const HIDDEN_PARTS = /<!--[\s\S]*?-->|<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/giu;
/** These stand inside a word or sentence. All other tags start something new. */
const INLINE = /<\/?(?:a|abbr|b|code|em|font|i|mark|s|small|span|strong|sub|sup|u)(?:\s[^>]*)?>/giu;
const plain = (html: string): string =>
  html
    .replace(HIDDEN_PARTS, ' ')
    .replace(INLINE, '')
    .replace(/<[^>]*>/gu, ' ')
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,6}));/giu, (match, ten, hex, name) => {
      if (name !== undefined) return NAMED[String(name).toLowerCase()] ?? match;
      const code = ten === undefined ? parseInt(String(hex), 16) : Number(ten);
      return code <= 0x10_ff_ff ? String.fromCodePoint(code) : match;
    });
const even = (text: string): string => text.replace(/\s+/gu, ' ').trim();

export function checkContent(
  expected: readonly ExpectedEmail[],
  emails: readonly (EmailContent | undefined)[],
): void {
  for (const [index, { contains = [], subject, to }] of expected.entries()) {
    const email = emails[index];
    const text = even(email?.text.trim() ? email.text : plain(email?.html ?? ''));
    const missing = contains.filter((part) => !text.includes(even(part)));
    if (missing.length === 0) continue;
    throw new AssertionError({
      message: `The email "${subject}" to ${to} does not contain ${missing.map((part) => JSON.stringify(part)).join(' or ')}. It says: ${text.slice(0, 2000)}`,
    });
  }
}
