import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { nameClicks } from '../dist/browser.js';
import { actionName, webhookTitle } from '../dist/titles.js';

test('names webhooks by their sender and event', () => {
  const cases: [string, Record<string, string>, string, string | undefined][] = [
    [
      '/hooks',
      { 'stripe-signature': 't=1' },
      '{"type":"invoice.paid"}',
      'Stripe webhook: invoice.paid',
    ],
    [
      '/hooks',
      { 'x-github-event': 'pull_request' },
      '{"action":"opened"}',
      'GitHub webhook: pull_request opened',
    ],
    ['/hooks', { 'x-github-event': 'push' }, '{}', 'GitHub webhook: push'],
    [
      '/api/polar',
      { 'webhook-signature': 'v1,x' },
      '{"type":"order.created"}',
      'Polar webhook: order.created',
    ],
    [
      '/api/clerk',
      { 'svix-signature': 'v1,x' },
      '{"type":"user.created"}',
      'Webhook: user.created',
    ],
    ['/webhooks/stripe', {}, '{"type":"charge.failed"}', 'Stripe webhook: charge.failed'],
    ['/webhooks/stripe', {}, '{"type":"charge', 'Stripe webhook'],
    ['/webhooks/other', {}, 'null', undefined],
    ['/webhooks/other', {}, '{"type":"<b>hi</b>"}', undefined],
    ['/orders', {}, '{"type":"gift"}', undefined],
  ];
  for (const [path, headers, body, title] of cases)
    assert.equal(webhookTitle(path, headers, body), title, `${path} ${body}`);
});

test('names Next.js server actions from the file that Next.js writes', () => {
  const folder = mkdtempSync(join(tmpdir(), 'replayground-'));
  const id = '40b73837ad497860c0a04a988c964a3f9fafc6fbd0';
  const inline = '408d91e249593d89c3af2de5d723658808e2ac07ea';
  try {
    mkdirSync(join(folder, '.next/dev/server'), { recursive: true });
    writeFileSync(
      join(folder, '.next/dev/server/server-reference-manifest.json'),
      JSON.stringify({
        node: {
          [id]: { exportedName: 'sendInvite' },
          [inline]: { exportedName: '$$RSC_SERVER_ACTION_0' },
        },
      }),
    );
    assert.equal(actionName({ 'next-action': id }, '', [folder]), 'sendInvite');
    assert.equal(actionName({ 'next-action': inline }, '', [folder]), undefined);
    assert.equal(
      actionName({}, `--x\r\nContent-Disposition: form-data; name="$ACTION_ID_${id}"\r\n`, [
        folder,
      ]),
      'sendInvite',
    );
    assert.equal(actionName({}, '{}', [folder]), undefined);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test('the browser script names the control that was clicked and never stops the click', () => {
  let click: ((event: { target: unknown }) => void) | undefined;
  const page = {
    addEventListener(_: string, listener: never) {
      click = listener;
    },
    cookie: '',
  };
  nameClicks(page as never);
  const press = (control: object | null): string => {
    page.cookie = '';
    click?.({ target: { closest: () => control } });
    return page.cookie;
  };
  const control = (attributes: Record<string, string>, more: object): object => ({
    getAttribute: (name: string) => attributes[name] ?? null,
    tagName: 'BUTTON',
    ...more,
  });
  assert.equal(
    press(control({}, { innerText: ' Send\n invite; now ' })),
    'replayground_click=Send%20invite%3B%20now; path=/; max-age=3; samesite=lax',
  );
  assert.match(press(control({ 'aria-label': 'Close' }, { innerText: 'x' })), /=Close;/u);
  assert.match(press(control({}, { tagName: 'INPUT', value: 'Save' })), /=Save;/u);
  assert.equal(press(control({}, { innerText: '' })), '');
  assert.equal(press(null), '');
  click?.({ target: null });
  click?.({
    target: {
      closest() {
        throw new Error('detached');
      },
    },
  });
});
