// Finds the library files that matter as Node loads them, so capture works however the app
// imports them and needs no change to its code.
import Module from 'node:module';

export interface Target {
  readonly library: string;
  readonly file: RegExp;
  readonly name: string;
  /** Code to run at the end of the file, for what the file does not export. */
  readonly inside?: string;
  readonly watch: (library: never) => void;
}

export function watchModules(targets: readonly Target[], onLibrary: (name: string) => void): void {
  const find = (file: string): Target | undefined => {
    if (!file.includes('node_modules')) return undefined;
    // The import hook of OpenTelemetry puts a file of its own in front of each module, under the
    // same address with this added. It then loads the real file, which is the one to watch.
    if (/[?&]iitm=/u.test(file)) return undefined;
    const path = file.replaceAll('\\', '/').split('?')[0] ?? '';
    return targets.find((target) => target.file.test(path));
  };
  Object.defineProperty(globalThis, CONFIGURE, {
    value(config: unknown) {
      onLibrary('next');
      return addExternal(config);
    },
  });
  const watched = new WeakSet<object>();
  const loaded = (target: Target | undefined, library: unknown): void => {
    if (
      target === undefined ||
      (typeof library !== 'function' && typeof library !== 'object') ||
      library === null
    )
      return;
    if (watched.has(library)) return;
    watched.add(library);
    try {
      target.watch(library as never);
      onLibrary(target.library);
    } catch {
      // An unknown version. The app still gets the library, only without capture.
    }
  };
  Object.defineProperty(globalThis, Symbol.for('replayground.loaded'), {
    value: (index: number, library: unknown) => loaded(targets[index], library),
  });

  const callAtEnd = (target: Target, library: string): string =>
    `\n;globalThis[Symbol.for('replayground.loaded')](${targets.indexOf(target)}, ${library});\n`;

  // ES modules: one line is added to the end of the file.
  // Not imported by name, because the import alone would stop an app on a Node without it.
  Module.registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      const target = result.format === 'module' ? find(url) : undefined;
      if (target === undefined || !result.source) return result;
      const source =
        typeof result.source === 'string'
          ? result.source
          : new TextDecoder().decode(result.source as Uint8Array);
      return { ...result, source: `${source}${callAtEnd(target, target.inside ?? target.name)}` };
    },
  });

  // CommonJS: loaders such as tsx read files themselves and skip the hook above, but all of
  // them still compile through here.
  type Compile = (
    this: { exports: unknown },
    code: string,
    file: string,
    ...rest: unknown[]
  ) => unknown;
  const prototype = Module.prototype as unknown as { _compile: Compile };
  const compile = prototype._compile;
  prototype._compile = function replaygroundCompile(code, file, ...rest) {
    const target = find(file);
    const inside = target?.inside;
    const own =
      target === undefined || inside === undefined
        ? keepLibrariesOutside(code, file)
        : `${code}${callAtEnd(target, inside)}`;
    const result = compile.call(this, own, file, ...rest);
    if (target !== undefined && inside === undefined) {
      const exported = this.exports as Record<string, unknown> | undefined;
      loaded(target, exported?.[target.name] ?? exported?.['default'] ?? exported);
    }
    return result;
  };
}

/** Next.js would bundle these into its own output, where the hooks above never see them. */
export const EXTERNAL = [
  '@redis/client',
  'bullmq',
  'ioredis',
  'mysql2',
  'nodemailer',
  'pg',
  'postgres',
  'redis',
] as const;
const NEXT_CONFIG = /[\\/]next[\\/]dist[\\/]server[\\/]config\.js$/u;
const CONFIGURE = Symbol.for('replayground.next');

function keepLibrariesOutside(code: string, file: string): string {
  if (!NEXT_CONFIG.test(file)) return code;
  // Same name and arguments as before, so the rest of the file does not notice.
  return code.replace(
    /async function loadConfig\(/u,
    `async function loadConfig(...args){return globalThis[Symbol.for('replayground.next')](await loadConfigForReplayground(...args))}\nasync function loadConfigForReplayground(`,
  );
}

export function addExternal<T>(config: T): T {
  if (typeof config !== 'object' || config === null || Object.isFrozen(config)) return config;
  const target = config as {
    serverExternalPackages?: readonly string[];
    transpilePackages?: readonly string[];
  };
  // Next.js refuses a package that is on both lists.
  const bundled = new Set(target.transpilePackages ?? []);
  target.serverExternalPackages = [
    ...new Set([
      ...(target.serverExternalPackages ?? []),
      ...EXTERNAL.filter((name) => !bundled.has(name)),
    ]),
  ];
  return config;
}
