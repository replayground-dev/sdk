// Something that was opened before `@replayground/test` loaded holds the process.
import './early.ts';
import { test } from 'node:test';
import { replay } from '@replayground/test';
import { defineConfig } from '@replayground/sdk';

const config = defineConfig({
  handlers: {
    email: () => {
      if (process.env['BROKEN'] === '1') throw new Error('No template named invite');
    },
  },
});
test('Send invite', () =>
  replay(config, { expect: {}, job: { data: {}, name: 'send-invite' }, queue: 'email' }));
