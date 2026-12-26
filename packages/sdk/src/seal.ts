// A request can only be replayed with its real cookies and signature. Those are encrypted
// with a key that stays in the developer's home folder, so the window, a saved history or a
// shared run never holds them in readable form.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homeFolder } from './access.js';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
let key: Buffer | undefined;

function readKey(): Buffer {
  const folder = homeFolder();
  const file = join(folder, 'key');
  if (!existsSync(file)) {
    mkdirSync(folder, { mode: 0o700, recursive: true });
    // Several processes may start at once. The key appears under its name only when it is
    // complete, and only for the first one, so nobody can read half of it.
    const draft = join(folder, `key-${randomBytes(6).toString('hex')}`);
    writeFileSync(draft, randomBytes(KEY_BYTES), { flag: 'wx', mode: 0o600 });
    try {
      linkSync(draft, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      rmSync(draft);
    }
  }
  const stored = readFileSync(file);
  if (stored.length !== KEY_BYTES)
    throw new Error('The Replayground key file is damaged. Delete it and start the app again.');
  return stored;
}

export function seal(value: unknown): string {
  key ??= readKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

export function unseal(sealed: string): unknown {
  key ??= readKey();
  const bytes = Buffer.from(sealed, 'base64');
  // Without this, Node accepts a shorter tag, which is easier to guess.
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV_BYTES), {
    authTagLength: TAG_BYTES,
  });
  decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  const body = Buffer.concat([
    decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)),
    decipher.final(),
  ]);
  return JSON.parse(body.toString('utf8'));
}
