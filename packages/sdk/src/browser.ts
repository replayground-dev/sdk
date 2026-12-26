// Tells Replayground which button started a request. Import it once in code that runs in the
// browser: `import '@replayground/sdk/browser'`. It does nothing in production builds.
import { CLICK_COOKIE } from '@replayground/protocol';

/** The few parts of the page this needs, so the package does not need the browser's types. */
interface Control {
  readonly innerText?: string;
  readonly value?: unknown;
  readonly tagName: string;
  readonly labels?: unknown;
  getAttribute(name: string): string | null;
}
interface Page {
  cookie: string;
  addEventListener(
    type: 'click',
    listener: (event: {
      readonly target: { closest?(selector: string): Control | null } | null;
    }) => void,
    options: { readonly capture: boolean; readonly passive: boolean },
  ): void;
}

const CONTROLS =
  'button, a, summary, [role="button"], [role="menuitem"], [role="tab"], input[type="submit"], input[type="button"]';
/** Long enough for the request that the click starts, and too short for one it did not start. */
const SECONDS = 3;
const MAX_LENGTH = 80;

function labelOf(control: Control): string {
  const text =
    control.getAttribute('aria-label') ??
    (control.tagName === 'INPUT' ? String(control.value ?? '') : control.innerText) ??
    '';
  return (text.trim() || control.getAttribute('title') || '')
    .replace(/\s+/gu, ' ')
    .slice(0, MAX_LENGTH);
}

export function nameClicks(page: Page): void {
  page.addEventListener(
    'click',
    ({ target }) => {
      try {
        const control = target?.closest?.(CONTROLS);
        const label = control ? labelOf(control) : '';
        if (label !== '')
          page.cookie = `${CLICK_COOKIE}=${encodeURIComponent(label)}; path=/; max-age=${SECONDS}; samesite=lax`;
      } catch {
        // A click must work whatever happens here.
      }
    },
    // Runs first, before the app's own handler sends its request.
    { capture: true, passive: true },
  );
}

const { document: page } = globalThis as { document?: Page };
let isDevelopment = false;
try {
  // Bundlers replace exactly this text. Without one there is no `process`, and this stays off.
  isDevelopment = process.env.NODE_ENV !== 'production';
} catch {}
if (isDevelopment && page !== undefined) nameClicks(page);
