// Gives a request a better name than its path. Runs on the background thread.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type Headers = Readonly<Record<string, string | string[] | undefined>>;

const ACTION_FIELD = /name="\$ACTION_ID_([\da-f]{20,80})"/u;
/** Next.js writes this file while it compiles a page. The names in it are the exported ones. */
const MANIFESTS = [
  '.next/dev/server/server-reference-manifest.json',
  '.next/server/server-reference-manifest.json',
];
const REREAD_MS = 1000;
const actions = new Map<string, string>();
let readAt = 0;

function readActions(folders: readonly string[]): void {
  for (const folder of new Set(folders)) {
    for (const file of MANIFESTS) {
      try {
        const { node } = JSON.parse(readFileSync(join(folder, file), 'utf8')) as {
          readonly node?: Readonly<Record<string, { readonly exportedName?: string }>>;
        };
        for (const [id, { exportedName }] of Object.entries(node ?? {}))
          // An action written inside a component has a made-up name.
          if (exportedName !== undefined && /^[a-z]\w*$/iu.test(exportedName))
            actions.set(id, exportedName);
      } catch {
        // Not a Next.js app, or the file is being written right now.
      }
    }
  }
}

/** The name of the server action that a request calls, such as `sendInvite`. */
export function actionName(
  headers: Headers,
  body: string,
  folders: readonly string[],
): string | undefined {
  const header = headers['next-action'];
  // Without JavaScript in the page, the form itself says which action it is for.
  const id = typeof header === 'string' ? header : ACTION_FIELD.exec(body.slice(0, 20_000))?.[1];
  if (id === undefined) return undefined;
  if (!actions.has(id) && Date.now() - readAt > REREAD_MS) {
    readAt = Date.now();
    readActions(folders);
  }
  const name = actions.get(id);
  // A default export has no name of its own.
  return name === 'default' ? undefined : name;
}

const EVENT = /^[\w.:/-]{1,80}$/u;
const event = (value: unknown): string | undefined =>
  typeof value === 'string' && EVENT.test(value) ? value : undefined;
const SENDERS: readonly (readonly [name: string, path: RegExp])[] = [
  ['Stripe', /stripe/iu],
  ['GitHub', /github/iu],
  ['Polar', /polar/iu],
];

/** "Stripe webhook: invoice.paid" */
export function webhookTitle(path: string, headers: Headers, body: string): string | undefined {
  const isStripe = headers['stripe-signature'] !== undefined;
  const github = event(headers['x-github-event']);
  // Polar and many others sign in the way of standardwebhooks.com.
  const isStandard =
    headers['webhook-signature'] !== undefined || headers['svix-signature'] !== undefined;
  if (!isStripe && github === undefined && !isStandard && !/\bwebhooks?\b/iu.test(path))
    return undefined;
  let content: { readonly type?: unknown; readonly action?: unknown } = {};
  try {
    content = (JSON.parse(body) ?? {}) as typeof content;
  } catch {
    // Another format, or cut off. The sender is still worth showing.
  }
  const sender = isStripe
    ? 'Stripe'
    : github !== undefined
      ? 'GitHub'
      : SENDERS.find(([, name]) => name.test(path))?.[0];
  const what =
    github === undefined
      ? event(content.type)
      : [github, event(content.action)].filter(Boolean).join(' ');
  if (sender === undefined && what === undefined) return undefined;
  const title = sender === undefined ? 'Webhook' : `${sender} webhook`;
  return what === undefined || what === '' ? title : `${title}: ${what}`;
}
