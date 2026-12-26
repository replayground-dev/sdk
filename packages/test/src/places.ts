// In a monorepo, the database driver may be installed only next to the code that uses it.
import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FRAME = /(?:\(|at (?:async )?)((?:file:\/\/|\/|[a-z]:[\\/])[^\n]*?):\d+:\d+\)?$/gimu;
const OWN = dirname(fileURLToPath(import.meta.url));

/** The folder of the first file in a stack that is neither this package nor the SDK. */
export function callerOf(stack: string | undefined): string | undefined {
  for (const [, place = ''] of (stack ?? '').matchAll(FRAME)) {
    const file = place.startsWith('file:') ? fileURLToPath(place) : place;
    if (dirname(file) !== OWN && !/[\\/]sdk[\\/]dist[\\/]config\.js$/u.test(file))
      return dirname(file);
  }
  return undefined;
}

function packageFolder(name: string, from: string): string | undefined {
  const own = name.split('/', name.startsWith('@') ? 2 : 1).join('/');
  for (let folder = from; ; folder = dirname(folder)) {
    const found = join(folder, 'node_modules', own);
    if (existsSync(found)) return realpathSync(found);
    if (dirname(folder) === folder) return undefined;
  }
}

/** Folders of the files that a handler imports, such as `import('./apps/worker/src/email.js')`. */
export function importsOf(work: unknown, from: string): readonly string[] {
  const found: string[] = [];
  for (const [, , name = ''] of String(work).matchAll(/\(\s*(["'`])([^"'`$\n]+)\1/gu)) {
    if (name.startsWith('file:')) found.push(dirname(fileURLToPath(name)));
    else if (name.startsWith('.') || isAbsolute(name)) found.push(dirname(resolve(from, name)));
    else {
      const folder = packageFolder(name, from);
      if (folder !== undefined) found.push(folder);
    }
  }
  return found;
}
