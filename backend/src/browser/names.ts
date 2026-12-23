/**
 * Pure helpers for the browser tools (docs/specs/2026-12-23-agent-browser.md): their names, the
 * allowed keys and URL schemes, activity rows and summaries. No database, Docker or Playwright
 * here, so the activity collector, the risk registry and the runner can import it.
 */

export const BROWSER_TOOLS = [
  'browser_navigate',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_press',
  'browser_tabs',
  'browser_request_takeover',
  'browser_show_user',
] as const;
export type BrowserTool = (typeof BROWSER_TOOLS)[number];

export function isBrowserTool(name: unknown): name is BrowserTool {
  return typeof name === 'string' && (BROWSER_TOOLS as readonly string[]).includes(name);
}

/** Tools whose results carry page content: untrusted, like fetch_page. */
export const isUntrustedBrowserTool = (name: unknown) =>
  isBrowserTool(name) && name !== 'browser_request_takeover' && name !== 'browser_show_user';

/** Named keys only, never a printable character: text goes through browser_type. */
export const BROWSER_KEYS = [
  'Enter',
  'Tab',
  'Escape',
  'Backspace',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Space',
] as const;
export type BrowserKey = (typeof BROWSER_KEYS)[number];

/**
 * The URL when the browser may open it: http and https only. `file:`, `chrome:`, `view-source:`
 * and the rest would read the container's own files or the browser's internals.
 */
export function navigableUrl(raw: string): URL | undefined {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  return u.protocol === 'http:' || u.protocol === 'https:' ? u : undefined;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const clip = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The host of a URL, or the text itself when it isn't one. */
export function hostOf(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return new URL(raw).host || raw;
  } catch {
    return raw;
  }
}

/** The plain line for a browser call (approval cards without a lookup, the approvals list). */
export function summarizeBrowser(toolName: string, input: unknown): string | undefined {
  const o = obj(input);
  switch (toolName) {
    case 'browser_navigate':
      return `Open ${str(o.url) ?? 'a page'} in its browser`;
    case 'browser_snapshot':
      return 'Read the page in its browser';
    case 'browser_click':
      return `Click ${str(o.ref) ?? '?'} in its browser`;
    case 'browser_type':
      return `Type "${clip(str(o.text) ?? '')}" into ${str(o.ref) ?? '?'} in its browser${o.submit === true ? ', then press Enter' : ''}`;
    case 'browser_press':
      return `Press ${str(o.key) ?? '?'} in its browser`;
    case 'browser_tabs':
      return `Tabs: ${str(o.action) ?? '?'}${typeof o.index === 'number' ? ` ${o.index}` : ''}`;
    case 'browser_request_takeover':
      return `Ask you to take over the browser: ${clip(str(o.reason) ?? '')}`;
    case 'browser_show_user':
      return `Show you its browser: ${clip(str(o.note) ?? '')}`;
    default:
      return undefined;
  }
}

/** openBrowser: the row carries an "Open browser" button in the chat. */
export type BrowserActivity = { label: string; detail?: string; openBrowser?: boolean };

/** The activity row of a browser call: "Opened example.com", "Clicked Submit", … */
export function browserActivity(toolName: string, input: unknown, output: unknown): BrowserActivity | undefined {
  const o = obj(input);
  const out = obj(output);
  const element = str(out.element);
  switch (toolName) {
    case 'browser_navigate':
      return { label: 'Opened', detail: hostOf(str(out.url) ?? str(o.url)) };
    case 'browser_snapshot':
      return { label: 'Read the page', detail: hostOf(str(out.url)) };
    case 'browser_click':
      return { label: 'Clicked', detail: element ?? str(o.ref) };
    case 'browser_type':
      return { label: 'Typed into', detail: element ?? str(o.ref) };
    case 'browser_press':
      return { label: 'Pressed', detail: str(o.key) };
    case 'browser_tabs':
      return { label: 'Tabs', detail: [str(o.action), typeof o.index === 'number' ? String(o.index) : undefined].filter(Boolean).join(' ') || undefined };
    case 'browser_request_takeover':
      return { label: 'Asked you to take over', detail: str(o.reason) ? clip(str(o.reason)!, 120) : undefined, openBrowser: true };
    case 'browser_show_user':
      return { label: 'Shared the browser', detail: str(o.note) ? clip(str(o.note)!, 120) : undefined, openBrowser: true };
    default:
      return undefined;
  }
}

/** `button "Submit"` from the first line of an element's aria snapshot (`- button "Submit" [ref=e5]`). */
export function describeElement(ariaLine: string): { role: string; name: string } | undefined {
  const first = ariaLine.split('\n').find((l) => l.trim().length > 0);
  if (!first) return undefined;
  const m = /^\s*-\s*([a-zA-Z]+)(?:\s+"((?:[^"\\]|\\.)*)")?/.exec(first);
  if (!m) return undefined;
  return { role: m[1]!, name: (m[2] ?? '').replace(/\\(.)/g, '$1') };
}

/** How an element is shown on a card and compared after approval: `button "Submit"`. */
export const elementLabel = (e: { role: string; name: string }) => (e.name ? `${e.role} "${e.name}"` : e.role);
