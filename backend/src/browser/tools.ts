/**
 * The browser tools (docs/specs/2026-12-23-agent-browser.md), in the shape of Playwright MCP's:
 * pages are read as Playwright's AI snapshot (`page.ariaSnapshot({ mode: 'ai' })`, with
 * `[ref=eN]` markers) and elements are found with the `aria-ref=eN` locator, never by screen
 * coordinates. Each call holds the agent lease for its length (lease.ts); page content is
 * untrusted. Declared-consequential and locked-down calls are gated in runner.ts `levelOf`, with
 * the card built here from the live page (`browserDescriber`).
 */
import { and, eq, inArray } from 'drizzle-orm';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { Describer } from '../connectors/connections.js';
import type { CallDescription } from '../connectors/types.js';
import { db } from '../db/client.js';
import { approvals } from '../db/schema.js';
import { sendPush } from '../notify.js';
import { canMixTools } from '../tools.js';
import { alfredOnly, withNotes } from '../notes.js';
import { leases, type TakeoverSource, USER_HAS_CONTROL, UserHasControl } from './lease.js';
import { browsers } from './manager.js';
import { BROWSER_KEYS, describeElement, elementLabel, hostOf, isBrowserTool, navigableUrl } from './names.js';
import { PAGE_CALL_TIMEOUT_MS, within, type BrowserSession, type PwLocator, type PwPage } from './session.js';

export type BrowserFlags = { untrusted: { seen: boolean }; priv: { seen: boolean } };
/** Per answer or task run: browser_request_takeover sends at most one push. */
export type BrowserRunState = { takeoverAsked: boolean };

export const SNAPSHOT_MAX_CHARS = 40_000;
const ACTION_TIMEOUT_MS = 10_000;
const NAV_TIMEOUT_MS = 30_000;
/** How long an action waits for the page to settle; tests set it to 0. */
export const browserTiming = { settleMs: 500 };

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A page's title; '' when the page doesn't answer in time (a busy page must not hold the lease). */
const titleOf = (p: PwPage) => within(p.title(), PAGE_CALL_TIMEOUT_MS, 'Reading the title').catch(() => '');

function minutesText(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return 'less than a minute';
  return m === 1 ? '1 minute' : `${m} minutes`;
}

/** The note a call gets instead of acting, right after the user had control. */
export const takeoverNote = (ms: number, toolName: string) =>
  `The user had control for ${minutesText(ms)}; the page may have changed. This is the page as it is now; continue from it. Your ${toolName} call was not carried out.`;

/** The note of a navigation whose page didn't finish loading. */
export const LOAD_UNFINISHED = "Loading didn't finish; this is the page as far as it loaded.";

/**
 * The current page as the model gets it: URL, title, the AI snapshot (cut at 40,000 characters), and
 * the tabs when there are several. `extra` is more outside text (it's screened); the `note` is
 * Alfred's own (notes.ts, not screened), and `noteOverride` replaces the cut note.
 */
async function pageResult(
  session: BrowserSession,
  page: PwPage,
  flags: BrowserFlags,
  extra: Record<string, unknown> = {},
  noteOverride?: string,
): Promise<Record<string, unknown>> {
  flags.untrusted.seen = true;
  let snapshot = await page.ariaSnapshot({ mode: 'ai', timeout: 15_000 });
  let note: string | undefined;
  if (snapshot.length > SNAPSHOT_MAX_CHARS) {
    note = `The snapshot was cut at ${SNAPSHOT_MAX_CHARS.toLocaleString('en-US')} of ${snapshot.length.toLocaleString('en-US')} characters.`;
    snapshot = snapshot.slice(0, SNAPSHOT_MAX_CHARS);
  }
  const pages = session.pages();
  const tabs = pages.length > 1 ? await tabList(session, page) : undefined;
  const outside = { ...extra, url: page.url(), title: await titleOf(page), ...(tabs ? { tabs } : {}), snapshot };
  note = noteOverride ?? note;
  return withNotes(outside, note ? { note } : {});
}

async function tabList(session: BrowserSession, current: PwPage) {
  return Promise.all(
    session.pages().map(async (p, index) => ({ index, url: p.url(), title: await titleOf(p), ...(p === current ? { current: true } : {}) })),
  );
}

type Resolved = { locator: PwLocator; role: string; name: string; label: string };

/** The element of a ref in the page's latest snapshot, or why not. */
async function resolveRef(page: PwPage, ref: string): Promise<Resolved | { error: string }> {
  // Alfred's own text, echoing only the model's ref: not screened.
  const gone = alfredOnly({ error: `Element ${ref} isn't on the page any more; take a new snapshot (browser_snapshot) and use its refs.` });
  if (!/^[a-z0-9]{1,20}$/i.test(ref)) return alfredOnly({ error: `"${ref}" isn't a ref; use one like e12 from the snapshot.` });
  const locator = page.locator(`aria-ref=${ref}`);
  const n = await locator.count().catch(() => 0);
  if (n !== 1) return gone;
  let line: string;
  try {
    // In ai mode: a default-mode snapshot makes Playwright forget the page's refs, and every
    // aria-ref lookup after it waits until it times out.
    line = await locator.ariaSnapshot({ mode: 'ai', timeout: 5_000 });
  } catch {
    return gone;
  }
  const e = describeElement(line) ?? { role: 'element', name: '' };
  return { locator, ...e, label: elementLabel(e) };
}

/** The card the user approved for this call; undefined when it wasn't gated. */
async function approvedCard(agentId: string, toolCallId: string | undefined): Promise<Record<string, string> | undefined> {
  if (!toolCallId) return undefined;
  const [row] = await db
    .select({ details: approvals.details })
    .from(approvals)
    .where(and(eq(approvals.agentId, agentId), eq(approvals.toolCallId, toolCallId), inArray(approvals.status, ['executing', 'approved'])));
  return row?.details ?? undefined;
}

/** Origin and path: a changed fragment or query doesn't count as another page. */
function pageKey(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return raw;
  }
}

/**
 * Why an approved call must not run: the page or the element isn't the one on the card any more
 * (the page moved on, or a task run used the browser while the approval waited). Undefined when
 * the call wasn't gated or still matches.
 */
async function changedSinceApproval(
  agentId: string,
  toolCallId: string | undefined,
  page: PwPage,
  what: string,
  el?: Resolved,
  ref?: string,
): Promise<string | undefined> {
  const card = await approvedCard(agentId, toolCallId);
  if (!card) return undefined;
  if (card.Page !== undefined && pageKey(card.Page) !== pageKey(page.url())) {
    return `The page changed since the user approved it: it is now ${page.url()}, not ${card.Page}. Nothing was ${what}.`;
  }
  if (el && card.Element !== undefined && card.Element !== el.label) {
    return `The element changed since the user approved it: ${ref} is now ${el.label}, not ${card.Element}. Nothing was ${what}.`;
  }
  return undefined;
}

/** After an action: let navigation start, then wait (briefly) for the page to load. */
async function settle(page: PwPage): Promise<void> {
  if (browserTiming.settleMs) await sleep(browserTiming.settleMs);
  await page.waitForLoadState('load', { timeout: 5_000 }).catch(() => {});
}

/**
 * One call under the agent lease on the current page. Right after a takeover it doesn't act:
 * it returns the page as it is now, with the note.
 */
async function withPage(
  agentId: string,
  toolName: string,
  flags: BrowserFlags,
  abortSignal: AbortSignal | undefined,
  fn: (session: BrowserSession, page: PwPage) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  try {
    return await leases.current.runAgent(agentId, async () => {
      if (abortSignal?.aborted) throw abortSignal.reason ?? new Error('aborted');
      const c = await browsers.current.session(agentId);
      if ('error' in c) return c;
      const ms = leases.current.takeNote(agentId);
      if (ms !== null) {
        const page = await c.session.front();
        return pageResult(c.session, page, flags, {}, takeoverNote(ms, toolName));
      }
      return await fn(c.session, await c.session.page());
    });
  } catch (err) {
    if (err instanceof UserHasControl) return alfredOnly({ error: err.message });
    if (abortSignal?.aborted) throw err;
    return { error: errorText(err) };
  }
}

const refField = z.string().min(1).max(20).describe('The element\'s ref from the latest snapshot, e.g. e12');
const consequentialField = z
  .boolean()
  .optional()
  .describe('Set to true when this sends, submits, buys, posts, deletes or changes account settings: the user approves it first.');

/**
 * @param source who the takeover request is from: a chat answer resumes on Return Control, a task run doesn't.
 */
export function browserTools(
  agent: { id: string; name: string },
  flags: BrowserFlags,
  opts: { source: TakeoverSource; state?: BrowserRunState },
): ToolSet {
  const agentId = agent.id;
  const state = opts.state ?? { takeoverAsked: false };

  return {
    browser_navigate: tool({
      description:
        'Opens an http or https URL in your browser\'s current tab, waits for it to load and returns the page as an accessibility snapshot with element refs. ' +
        'Your browser keeps its sign-ins, cookies and tabs between answers.',
      inputSchema: z.object({ url: z.string().min(1).max(8_000).describe('The http(s) URL to open') }),
      execute: async ({ url }, { abortSignal }) => {
        const u = navigableUrl(url);
        if (!u) return alfredOnly({ error: 'Only http and https pages can be opened.' });
        return withPage(agentId, 'browser_navigate', flags, abortSignal, async (session, page) => {
          try {
            await page.goto(u.href, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
          } catch (err) {
            if (abortSignal?.aborted) throw err;
            // A slow page may still have content worth reading.
            // The error is outside text (it can carry the page's host): its own field, screened.
            return pageResult(session, page, flags, { loadError: errorText(err) }, LOAD_UNFINISHED);
          }
          return pageResult(session, await session.page(), flags);
        });
      },
    }),

    browser_snapshot: tool({
      description: `Returns the current page of your browser as an accessibility snapshot: roles, names and [ref=eN] markers to act on (at most ${SNAPSHOT_MAX_CHARS.toLocaleString('en-US')} characters).`,
      inputSchema: z.object({}),
      execute: async (_input, { abortSignal }) => withPage(agentId, 'browser_snapshot', flags, abortSignal, (session, page) => pageResult(session, page, flags)),
    }),

    browser_click: tool({
      description:
        'Clicks an element of the current page by its ref from the latest snapshot, and returns the new snapshot. ' +
        'Set consequential to true for anything that sends, submits, buys, posts, deletes or changes settings.',
      inputSchema: z.object({ ref: refField, consequential: consequentialField }),
      execute: async ({ ref }, { abortSignal, toolCallId }) =>
        withPage(agentId, 'browser_click', flags, abortSignal, async (session, page) => {
          const el = await resolveRef(page, ref);
          if ('error' in el) return el;
          const changed = await changedSinceApproval(agentId, toolCallId, page, 'clicked', el, ref);
          if (changed) return { error: changed };
          await el.locator.click({ timeout: ACTION_TIMEOUT_MS });
          await settle(page);
          return pageResult(session, await session.page(), flags, { element: el.name || el.role });
        }),
    }),

    browser_type: tool({
      description:
        'Fills a text field of the current page (by its ref) with the text, replacing what was there; with submit, presses Enter after. Returns the new snapshot. ' +
        'Set consequential to true when this sends, submits, buys, posts, deletes or changes settings.',
      inputSchema: z.object({
        ref: refField,
        text: z.string().max(20_000),
        submit: z.boolean().optional().describe('Press Enter after typing'),
        consequential: consequentialField,
      }),
      execute: async ({ ref, text, submit }, { abortSignal, toolCallId }) =>
        withPage(agentId, 'browser_type', flags, abortSignal, async (session, page) => {
          const el = await resolveRef(page, ref);
          if ('error' in el) return el;
          const changed = await changedSinceApproval(agentId, toolCallId, page, 'typed', el, ref);
          if (changed) return { error: changed };
          await el.locator.fill(text, { timeout: ACTION_TIMEOUT_MS });
          if (submit) {
            await el.locator.press('Enter', { timeout: ACTION_TIMEOUT_MS });
            await settle(page);
          }
          return pageResult(session, await session.page(), flags, { element: el.name || el.role });
        }),
    }),

    browser_press: tool({
      description:
        `Presses a named key on the focused element of the current page: ${BROWSER_KEYS.join(', ')}. Never text: use browser_type for that. ` +
        'Set consequential to true when the key sends, submits, buys, posts, deletes or changes settings.',
      inputSchema: z.object({ key: z.enum(BROWSER_KEYS), consequential: consequentialField }),
      execute: async ({ key }, { abortSignal, toolCallId }) =>
        withPage(agentId, 'browser_press', flags, abortSignal, async (session, page) => {
          const changed = await changedSinceApproval(agentId, toolCallId, page, 'pressed');
          if (changed) return { error: changed };
          await within(page.keyboard.press(key), ACTION_TIMEOUT_MS, `Pressing ${key}`);
          await settle(page);
          return pageResult(session, await session.page(), flags);
        }),
    }),

    browser_tabs: tool({
      description: 'Manages your browser\'s tabs: list them, select one by index (it becomes current), open a new one, or close one by index.',
      inputSchema: z.object({ action: z.enum(['list', 'select', 'new', 'close']), index: z.number().int().min(0).max(100).optional() }),
      execute: async ({ action, index }, { abortSignal }) =>
        withPage(agentId, 'browser_tabs', flags, abortSignal, async (session, page) => {
          switch (action) {
            case 'list':
              flags.untrusted.seen = true;
              return { tabs: await tabList(session, page) };
            case 'select':
              if (index === undefined) return alfredOnly({ error: 'Give the index of the tab to select.' });
              return pageResult(session, await session.select(index), flags);
            case 'new':
              return pageResult(session, await session.newTab(), flags);
            case 'close':
              if (index === undefined) return alfredOnly({ error: 'Give the index of the tab to close.' });
              await session.close(index);
              return pageResult(session, await session.page(), flags);
          }
        }),
    }),

    browser_request_takeover: tool({
      description:
        'Asks the user to take over your browser when a sign-in screen or a CAPTCHA blocks the task. They get a push notification and an "Open browser" button that link to the live browser. ' +
        'At most once per answer. Never ask for passwords; the user signs in themselves.',
      inputSchema: z.object({ reason: z.string().min(1).max(300).describe('What the user should do, e.g. "Sign in to example.com"') }),
      execute: async ({ reason }) => {
        if (state.takeoverAsked) return { error: 'You already asked the user to take over in this answer.' };
        if (leases.current.state(agentId).holder === 'user') return { note: 'The user already has control of the browser.' };
        // Set before any await: two calls in one step still send one push.
        state.takeoverAsked = true;
        if (!(await browsers.current.enabled(agentId))) {
          state.takeoverAsked = false;
          return { error: 'The browser is turned off.' };
        }
        leases.current.requestTakeover(agentId, opts.source);
        void sendPush({ title: agent.name, body: `${agent.name} needs you in the browser: ${reason}`, url: `/#/a/${agentId}/browser` }).catch(() => {});
        return {
          requested: true,
          note:
            opts.source === 'chat'
              ? 'The user got a push. End your answer now and tell them what to do; when they return control you get a message and carry on.'
              : 'The user got a push. This run doesn\'t wait for them; finish the run.',
        };
      },
    }),

    // Chat only: a task run has no chat to put the button in.
    ...(opts.source === 'chat'
      ? {
          browser_show_user: tool({
            description:
              'Puts an "Open browser" button in your answer, so the user can look at your browser live: to check what you found, or watch. ' +
              'No push and no takeover; they can still take control from there. Only when the user asks to see or watch the browser.',
            inputSchema: z.object({
              note: z.string().max(300).optional().describe('What to look at, e.g. "The search results for flights to Rome"'),
            }),
            execute: async () => {
              if (!(await browsers.current.enabled(agentId))) return { error: 'The browser is turned off.' };
              return { shown: true, note: 'The user sees an "Open browser" button under this step.' };
            },
          }),
        }
      : {}),
  };
}

/** The card of a gated browser call, from the live page: URL, title, the element's role and name, the exact text. A ref that no longer resolves is refused. */
export function browserDescriber(agentId: string): Describer {
  return (toolName, input) => {
    if (!isBrowserTool(toolName)) return undefined;
    const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    return (async (): Promise<CallDescription> => {
      if (toolName === 'browser_navigate') {
        const u = navigableUrl(String(o.url ?? ''));
        if (!u) return { refuse: 'Only http and https pages can be opened.' };
        return { summary: `Open ${u.href} in its browser`, details: { URL: u.href } };
      }
      try {
        return await leases.current.runAgent(agentId, async (): Promise<CallDescription> => {
          const c = await browsers.current.session(agentId);
          if ('error' in c) return { refuse: c.error };
          const page = await c.session.page();
          const url = page.url();
          const details: Record<string, string> = { Page: url, Title: await titleOf(page) };
          const host = hostOf(url) ?? url;
          if (toolName === 'browser_press') {
            details.Key = String(o.key ?? '');
            return { summary: `Press ${details.Key} on ${host}`, details };
          }
          if (toolName !== 'browser_click' && toolName !== 'browser_type') return { summary: `Use ${toolName} on ${host}`, details };
          const el = await resolveRef(page, String(o.ref ?? ''));
          if ('error' in el) return { refuse: el.error };
          details.Element = el.label;
          if (toolName === 'browser_click') return { summary: `Click ${el.label} on ${host}`, details };
          details.Text = String(o.text ?? '');
          if (o.submit === true) details.Then = 'Press Enter';
          return { summary: `Type into ${el.label} on ${host}${o.submit === true ? ' and press Enter' : ''}`, details };
        });
      } catch (err) {
        if (err instanceof UserHasControl) return { refuse: USER_HAS_CONTROL };
        return { refuse: `couldn't look at the page: ${errorText(err)}` };
      }
    })();
  };
}

/** Adds the browser's cards to a describer. */
export function withBrowserCard(agentId: string, describe: Describer | undefined): Describer {
  const browser = browserDescriber(agentId);
  return (toolName, input, signal) => (isBrowserTool(toolName) ? browser(toolName, input, signal) : describe?.(toolName, input, signal));
}

/** Whether an answer of this agent gets the browser: it's on, and the model can mix our tools with the provider's. */
export async function browserOn(agent: { id: string; provider: string; model: string }): Promise<boolean> {
  return canMixTools(agent.provider, agent.model) && (await browsers.current.enabled(agent.id));
}
