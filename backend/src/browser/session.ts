/**
 * One agent's Playwright connection to its browser over CDP (docs/specs/2026-12-23-agent-browser.md),
 * and which tab is current. Typed structurally with only what the tools use, so tests can pass a
 * fake browser; the real one comes from `chromium.connectOverCDP` (manager.ts).
 */

export interface PwLocator {
  click(opts?: { timeout?: number }): Promise<void>;
  fill(text: string, opts?: { timeout?: number }): Promise<void>;
  press(key: string, opts?: { timeout?: number }): Promise<void>;
  ariaSnapshot(opts?: { mode?: 'ai' | 'default'; timeout?: number }): Promise<string>;
  count(): Promise<number>;
}

export interface PwPage {
  url(): string;
  title(): Promise<string>;
  goto(url: string, opts?: { waitUntil?: 'load' | 'domcontentloaded'; timeout?: number }): Promise<unknown>;
  /** `mode: 'ai'`: the snapshot with `[ref=eN]` markers, as Playwright MCP uses. */
  ariaSnapshot(opts?: { mode?: 'ai' | 'default'; timeout?: number }): Promise<string>;
  /** `aria-ref=eN` resolves a ref of the page's latest AI snapshot. */
  locator(selector: string): PwLocator;
  keyboard: { press(key: string): Promise<void> };
  evaluate<R>(fn: () => R): Promise<R>;
  bringToFront(): Promise<void>;
  close(): Promise<void>;
  isClosed(): boolean;
  waitForLoadState(state?: 'load' | 'domcontentloaded', opts?: { timeout?: number }): Promise<void>;
}

/** A JavaScript dialog (alert, confirm, prompt, beforeunload). */
export interface PwDialog {
  type(): string;
  accept(): Promise<void>;
  dismiss(): Promise<void>;
}

export interface PwContext {
  pages(): PwPage[];
  newPage(): Promise<PwPage>;
  on(event: 'page', cb: (page: PwPage) => void): unknown;
  on(event: 'dialog', cb: (dialog: PwDialog) => void): unknown;
}

export interface PwBrowser {
  contexts(): PwContext[];
  on(event: 'disconnected', cb: () => void): unknown;
  close(): Promise<void>;
  isConnected(): boolean;
}

export type Connect = (cdpUrl: string, headers: Record<string, string>) => Promise<PwBrowser>;

/** How long a call into a page (its title, its visibility) may take; a busy page must not hold the lease. */
export const PAGE_CALL_TIMEOUT_MS = 3_000;

/** The promise, or a rejection after `ms`. */
export function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** What Playwright does with a dialog nobody handles: beforeunload is accepted, the rest dismissed. */
const settleDialog = (d: PwDialog) => void (d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => {});

/** The tabs of one browser and the current one: the last selected, or the last one opened. */
export class BrowserSession {
  private currentPage: PwPage | undefined;
  private readonly context: PwContext;
  /** Dialogs opened while the user had control, left for them; settled before the agent's next call. */
  private readonly userDialogs = new Set<PwDialog>();

  /** @param userHasControl while true, dialogs stay open for the user instead of being dismissed. */
  constructor(
    readonly browser: PwBrowser,
    private readonly userHasControl: () => boolean = () => false,
  ) {
    const ctx = browser.contexts()[0];
    if (!ctx) throw new Error('The browser has no window.');
    this.context = ctx;
    // A tab or popup an action opens becomes current.
    ctx.on('page', (p) => {
      this.currentPage = p;
    });
    // With a listener Playwright no longer auto-dismisses dialogs, so one the user must answer
    // during a takeover (a confirm, a prompt) stays open for them.
    ctx.on('dialog', (d) => {
      if (this.userHasControl()) this.userDialogs.add(d);
      else settleDialog(d);
    });
  }

  /** Settles dialogs the user left open; an open dialog would block every call into its page. */
  private settleUserDialogs(): void {
    for (const d of this.userDialogs) settleDialog(d);
    this.userDialogs.clear();
  }

  get connected(): boolean {
    return this.browser.isConnected();
  }

  pages(): PwPage[] {
    return this.context.pages().filter((p) => !p.isClosed());
  }

  /** The current page; a new tab when none is open. */
  async page(): Promise<PwPage> {
    this.settleUserDialogs();
    if (this.currentPage && !this.currentPage.isClosed()) return this.currentPage;
    const open = this.pages();
    this.currentPage = open.at(-1) ?? (await this.context.newPage());
    return this.currentPage;
  }

  index(page: PwPage): number {
    return this.pages().indexOf(page);
  }

  /** After a takeover: the tab the user left in front becomes current. */
  async front(): Promise<PwPage> {
    this.settleUserDialogs();
    for (const p of this.pages()) {
      const visible = await within(
        p.evaluate(() => document.visibilityState === 'visible'),
        PAGE_CALL_TIMEOUT_MS,
        'Checking the tab',
      ).catch(() => false);
      if (visible) {
        this.currentPage = p;
        return p;
      }
    }
    return this.page();
  }

  async select(index: number): Promise<PwPage> {
    const p = this.pages()[index];
    if (!p) throw new Error(`There is no tab ${index}.`);
    this.currentPage = p;
    await within(p.bringToFront(), PAGE_CALL_TIMEOUT_MS, 'Bringing the tab to front').catch(() => {});
    return p;
  }

  async newTab(): Promise<PwPage> {
    const p = await this.context.newPage();
    this.currentPage = p;
    return p;
  }

  async close(index: number): Promise<void> {
    const p = this.pages()[index];
    if (!p) throw new Error(`There is no tab ${index}.`);
    // Closing the last window quits headful Chromium (the entrypoint then restarts it and drops
    // this connection): keep a blank tab open instead.
    if (this.pages().length === 1) this.currentPage = await this.context.newPage();
    await p.close();
    if (this.currentPage === p) this.currentPage = undefined;
  }

  /** Disconnects; the browser and its tabs keep running. */
  async disconnect(): Promise<void> {
    await this.browser.close().catch(() => {});
  }
}
