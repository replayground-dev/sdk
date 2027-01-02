import assert from 'node:assert/strict';
import { test } from 'node:test';
import { watchFlows } from '../dist/libraries/bullmq.js';
import { readRaw } from '../dist/libraries/nodemailer.js';
import { begin, within } from '../dist/notes.js';

const link = 'https://app.example.dev/reset/Zq81xKpL0wZq81xKpL0w?token=plain-secret';
const base64 = (text: string): string => Buffer.from(text).toString('base64');
const mail = (headers: readonly string[], body: string): string =>
  ['Subject: Hi', ...headers, '', body].join('\r\n');

test('decodes a message that is already written, so that its links can be masked', () => {
  const html = ['Content-Type: text/html; charset=utf-8'];
  assert.equal(readRaw(mail([], link)).text, link);
  assert.equal(
    readRaw(mail([...html, 'Content-Transfer-Encoding: base64'], base64(link))).html,
    link,
  );
  const quoted = `${link.slice(0, 20)}=\r\n${link.slice(20).replace('=', '=3D')} caf=C3=A9`;
  assert.equal(
    readRaw(mail([...html, 'Content-Transfer-Encoding: quoted-printable'], quoted)).html,
    `${link} caf\u00e9`,
  );
  assert.equal(readRaw(mail(['Content-Transfer-Encoding: x-own'], base64(link))).text, undefined);
  assert.equal(
    readRaw(Buffer.from('Subject: =?UTF-8?B?w6k=?= =?utf-8?Q?_=C3=A9!?=\n\nx')).subject,
    '\u00e9 \u00e9!',
  );
});

test('takes the text of a message in parts, and leaves out its files', () => {
  const part = (type: string, body: string, more = ''): string =>
    `--b1\r\nContent-Type: ${type}\r\nContent-Transfer-Encoding: base64${more}\r\n\r\n${base64(body)}\r\n`;
  const body = [
    part('text/plain', 'plain'),
    part('text/html', '<p>html</p>'),
    part('application/pdf', 'file'),
    part('text/plain', 'notes', '\r\nContent-Disposition: attachment'),
    '--b1--',
  ].join('');
  const { html, text } = readRaw(mail(['Content-Type: multipart/mixed;\r\n boundary="b1"'], body));
  assert.deepEqual([html, text], ['<p>html</p>', 'plain']);
  assert.deepEqual(readRaw(mail(['Content-Type: multipart/mixed'], body)).text, undefined);
});

test('gives the app the error of a flow on a promise that nobody else listens to', async () => {
  const inner = Promise.reject(new Error('bad data'));
  inner.catch(() => undefined);
  class Producer {
    add(): Promise<unknown> {
      return inner;
    }
    addBulk(): Promise<unknown> {
      return inner;
    }
  }
  watchFlows({ prototype: Producer.prototype } as never);
  const given = within(
    begin('request', {}, () => [], true),
    () => (new Producer().add as (flow: object) => Promise<unknown>)({ name: 'a', queueName: 'q' }),
  );
  assert.notEqual(given, inner);
  await assert.rejects(given, /bad data/u);
});
