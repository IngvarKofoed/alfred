/**
 * Agent browsers (docs/specs/2026-12-23-agent-browser.md): one persistent browser container per
 * agent, created when the user turns it on, with the computer manager's patterns (enable,
 * disable, restart, a reset that keeps the profile, delete profile, startup with retries, removal
 * on agent delete). Status, subnet and token live in Postgres (`agent_browsers`); the lease and
 * the Playwright connection live in memory.
 */
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { fetch } from 'undici';
import { containerIp, type DockerApi, type DockerConfig, dockerFromEnv, ensureResolvConf } from '../computer/docker.js';
import { db } from '../db/client.js';
import { type AgentBrowser, agentBrowsers, agents, type BrowserStatus } from '../db/schema.js';
import { allocateSubnet, ensureNetwork as ensureNetworkIn, networkState, SubnetsExhausted } from '../subnets.js';
import {
  BROWSER_IMAGE,
  BROWSER_LABELS,
  BROWSER_STOP_S,
  browserContainerName,
  browserContainerSpec,
  BROWSERD_PORT,
  browserNetworkName,
  browserNetworkSpec,
  profileVolumeName,
} from './docker.js';
import { alfredOnly } from '../notes.js';
import { type LeaseState, leases } from './lease.js';
import { BrowserSession, type Connect, type PwBrowser } from './session.js';

type Log = (err: unknown, msg: string) => void;

export type BrowserAction = 'enable' | 'disable' | 'restart' | 'reset' | 'delete-profile';
export const BROWSER_LONG_ACTIONS: readonly BrowserAction[] = ['enable', 'restart', 'reset', 'delete-profile'];

/** `GET /api/agents/:id/browser`. */
export type BrowserState = {
  available: boolean;
  reason: string | null;
  enabled: boolean;
  status: 'off' | BrowserStatus;
  error: string | null;
  lease: LeaseState;
  takeoverRequested: boolean;
};

/** Thrown by the actions, with the HTTP status to answer. */
export class BrowserError extends Error {
  constructor(
    readonly code: 404 | 409 | 502,
    message: string,
  ) {
    super(message);
  }
}

export type BrowserManagerOptions = {
  docker?: () => DockerConfig;
  /** browserd's base URL, http:// (tests point it at a fake). */
  browserdUrl?: (row: AgentBrowser) => string;
  /** Opens the CDP connection (tests pass a fake Playwright browser). */
  connect?: Connect;
  healthTimeoutMs?: number;
  healthIntervalMs?: number;
  /** How long to keep trying the CDP connection once browserd is healthy (it answers 502 until Chromium is up). */
  cdpRetryMs?: number;
  startRetryMs?: number;
  startRetries?: number;
  log?: Log;
};

const newToken = () => randomBytes(32).toString('hex');
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The real connection: Playwright over CDP through browserd, with its bearer token. No browsers are downloaded. */
const playwrightConnect: Connect = async (cdpUrl, headers) => {
  const { chromium } = await import('playwright-core');
  return (await chromium.connectOverCDP(cdpUrl, { headers, timeout: 15_000 })) as unknown as PwBrowser;
};

export function createBrowserManager(opts: BrowserManagerOptions = {}) {
  const log: Log = opts.log ?? ((err, msg) => console.error(msg, err));
  const browserdUrl = opts.browserdUrl ?? ((row: AgentBrowser) => `http://${containerIp(row.subnet)}:${BROWSERD_PORT}`);
  const connect = opts.connect ?? playwrightConnect;
  const healthTimeoutMs = opts.healthTimeoutMs ?? 60_000;
  const healthIntervalMs = opts.healthIntervalMs ?? 500;
  const cdpRetryMs = opts.cdpRetryMs ?? 30_000;
  const startRetryMs = opts.startRetryMs ?? 10_000;
  const startRetries = opts.startRetries ?? 30;
  let dockerConfig: DockerConfig | undefined;
  const docker = (): DockerConfig => (dockerConfig ??= (opts.docker ?? dockerFromEnv)());
  /** Agents with a long action in progress. */
  const busy = new Map<string, Promise<void>>();
  /** The Playwright connection per agent, while it's open (or opening). */
  const sessions = new Map<string, Promise<BrowserSession>>();

  async function row(agentId: string): Promise<AgentBrowser | undefined> {
    const [r] = await db.select().from(agentBrowsers).where(eq(agentBrowsers.agentId, agentId));
    return r;
  }

  async function update(agentId: string, patch: Partial<AgentBrowser>): Promise<AgentBrowser | undefined> {
    const [r] = await db
      .update(agentBrowsers)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(agentBrowsers.agentId, agentId))
      .returning();
    return r;
  }

  async function availability(): Promise<{ api: DockerApi } | { reason: string }> {
    const d = docker();
    if ('error' in d) return { reason: d.error };
    try {
      await d.api.ping();
    } catch (err) {
      return { reason: `Docker can't be reached through the socket proxy (${errorText(err)}). Is it running (docker compose up -d socket-proxy)?` };
    }
    try {
      if (!(await d.api.imageExists(BROWSER_IMAGE))) {
        return { reason: `The browser image ${BROWSER_IMAGE} is missing. Build it with: sudo scripts/build-image.sh` };
      }
    } catch (err) {
      return { reason: `Docker couldn't check the browser image (${errorText(err)}).` };
    }
    return { api: d.api };
  }

  async function requireApi(): Promise<DockerApi> {
    const a = await availability();
    if ('reason' in a) throw new BrowserError(409, a.reason);
    return a.api;
  }

  async function insertRow(agentId: string, api: DockerApi): Promise<AgentBrowser> {
    try {
      return await allocateSubnet(api, async (subnet) => {
        const [r] = await db
          .insert(agentBrowsers)
          .values({ agentId, enabled: true, status: 'creating', subnet, token: newToken() })
          .onConflictDoNothing({ target: agentBrowsers.agentId })
          .returning();
        return r ?? (await row(agentId))!;
      });
    } catch (err) {
      if (err instanceof SubnetsExhausted) throw new BrowserError(409, err.message);
      throw err;
    }
  }

  async function healthy(r: AgentBrowser): Promise<boolean> {
    try {
      const res = await fetch(`${browserdUrl(r)}/health`, { signal: AbortSignal.timeout(5_000) });
      await res.body?.cancel().catch(() => {});
      return res.ok;
    } catch {
      return false;
    }
  }

  async function waitHealthy(r: AgentBrowser): Promise<void> {
    const deadline = Date.now() + healthTimeoutMs;
    for (;;) {
      if (await healthy(r)) return;
      if (Date.now() >= deadline) throw new Error('The browser didn\'t come up in time.');
      await sleep(healthIntervalMs);
    }
  }

  const cdpUrl = (r: AgentBrowser) => `${browserdUrl(r).replace(/^http/, 'ws')}/cdp`;
  const auth = (r: AgentBrowser) => ({ authorization: `Bearer ${r.token}` });

  /** Connects over CDP, trying again with backoff while browserd answers 502 (Chromium still starting). */
  async function connectWithRetry(r: AgentBrowser): Promise<BrowserSession> {
    const deadline = Date.now() + cdpRetryMs;
    let wait = 250;
    for (;;) {
      try {
        const b = await connect(cdpUrl(r), auth(r));
        try {
          return new BrowserSession(b, () => leases.current.state(r.agentId).holder === 'user');
        } catch (err) {
          await b.close().catch(() => {});
          throw err;
        }
      } catch (err) {
        if (Date.now() >= deadline) throw new Error(`Couldn't connect to the browser: ${errorText(err)}`);
        await sleep(Math.min(wait, Math.max(0, deadline - Date.now())));
        wait = Math.min(wait * 2, 4_000);
      }
    }
  }

  /** The agent's open connection, or a new one. */
  function sessionOf(r: AgentBrowser): Promise<BrowserSession> {
    const existing = sessions.get(r.agentId);
    if (existing) return existing;
    const p = connectWithRetry(r).then((s) => {
      s.browser.on('disconnected', () => {
        if (sessions.get(r.agentId) === p) sessions.delete(r.agentId);
      });
      return s;
    });
    sessions.set(r.agentId, p);
    p.catch(() => {
      if (sessions.get(r.agentId) === p) sessions.delete(r.agentId);
    });
    return p;
  }

  /** Drops the connection and the user's lease: the browser is going away or restarting. */
  async function drop(agentId: string): Promise<void> {
    const p = sessions.get(agentId);
    sessions.delete(agentId);
    leases.current.reset(agentId);
    if (p) await p.then((s) => s.disconnect()).catch(() => {});
  }

  async function ensureNetwork(api: DockerApi, r: AgentBrowser): Promise<AgentBrowser> {
    const subnet = await ensureNetworkIn(api, browserNetworkName(r.agentId), r.subnet, (s) => browserNetworkSpec(r.agentId, s), async (s) => {
      await update(r.agentId, { subnet: s });
    });
    return subnet === r.subnet ? r : { ...r, subnet };
  }

  /** Healthy, and the CDP connection opens (kept for the tools). */
  async function ready(r: AgentBrowser): Promise<void> {
    await waitHealthy(r);
    await sessionOf(r);
  }

  /** A new container with a fresh token, started and connected. The profile volume is kept. */
  async function createContainer(api: DockerApi, agentId: string): Promise<AgentBrowser> {
    await drop(agentId);
    let r = (await update(agentId, { token: newToken() }))!;
    await api.removeContainer(browserContainerName(agentId));
    r = await ensureNetwork(api, r);
    await api.createVolume(profileVolumeName(agentId), BROWSER_LABELS(agentId));
    const id = await api.createContainer(browserContainerSpec(agentId, r.token, r.subnet, ensureResolvConf()));
    await api.startContainer(browserContainerName(agentId));
    await ready(r);
    return (await update(agentId, { containerId: id }))!;
  }

  async function startExisting(api: DockerApi, r: AgentBrowser): Promise<AgentBrowser> {
    const c = await api.inspectContainer(browserContainerName(r.agentId));
    if (!c.exists) return createContainer(api, r.agentId);
    // A network with another subnet than the stored one: the container's address can't be on it, so both are made afresh.
    if ((await networkState(api, browserNetworkName(r.agentId), r.subnet)) === 'other') return createContainer(api, r.agentId);
    r = await ensureNetwork(api, r);
    if (!c.running) await api.startContainer(browserContainerName(r.agentId));
    await ready(r);
    return r;
  }

  /** Stops Chromium cleanly (SIGTERM, Docker's 10 s grace), so the session is restored on start. */
  const stop = (api: DockerApi, agentId: string) => api.stopContainer(browserContainerName(agentId), BROWSER_STOP_S);

  function background(agentId: string, what: string, fn: (api: DockerApi) => Promise<unknown>, api: DockerApi): void {
    const p = (async () => {
      try {
        await fn(api);
        await update(agentId, { status: 'running', error: null });
      } catch (err) {
        log(err, `browser: ${what} failed`);
        await update(agentId, { status: 'error', error: errorText(err) }).catch((e) => log(e, 'browser: saving the error failed'));
      } finally {
        busy.delete(agentId);
      }
    })();
    busy.set(agentId, p);
  }

  function stateOf(agentId: string, r: AgentBrowser | undefined, avail: { reason: string } | { api: DockerApi }): BrowserState {
    const reason = 'reason' in avail ? avail.reason : null;
    return {
      available: reason === null,
      reason,
      enabled: r?.enabled ?? false,
      status: r?.enabled ? r.status : 'off',
      error: r?.enabled ? r.error : null,
      lease: leases.current.state(agentId),
      takeoverRequested: leases.current.takeoverRequested(agentId),
    };
  }

  async function assertAgent(agentId: string) {
    const [a] = await db.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId));
    if (!a) throw new BrowserError(404, 'Agent not found');
  }

  async function startAll(attempt: number): Promise<void> {
    let rows = await db.select().from(agentBrowsers).where(eq(agentBrowsers.enabled, true));
    if (attempt > 0) rows = rows.filter((r) => r.status === 'error');
    if (!rows.length) return;
    const avail = await availability();
    if ('reason' in avail) {
      if (attempt === 0) log(new Error(avail.reason), 'browser: not starting agent browsers');
      for (const r of rows) if (!busy.has(r.agentId)) await update(r.agentId, { status: 'error', error: avail.reason });
      if (!('error' in docker()) && attempt < startRetries) {
        setTimeout(() => void startAll(attempt + 1).catch((err) => log(err, 'browser: starting agent browsers failed')), startRetryMs).unref();
      }
      return;
    }
    for (const r of rows) {
      if (busy.has(r.agentId)) continue;
      await update(r.agentId, { status: 'creating', error: null });
      background(r.agentId, 'start', (a) => startExisting(a, r), avail.api);
    }
  }

  return {
    async state(agentId: string): Promise<BrowserState> {
      let r = await row(agentId);
      const avail = await availability();
      if (r?.enabled && 'api' in avail && !busy.has(agentId) && (r.status === 'running' || r.status === 'stopped')) {
        try {
          const c = await avail.api.inspectContainer(browserContainerName(agentId));
          const now: BrowserStatus = c.exists && c.running ? 'running' : 'stopped';
          if (now !== r.status) r = await update(agentId, { status: now });
        } catch (err) {
          log(err, 'browser: inspecting the container failed');
        }
      }
      if (r && busy.has(agentId)) r = { ...r, status: 'creating' };
      return stateOf(agentId, r, avail);
    },

    /** Whether the agent's browser is on: its answers get the browser tools and 50 steps. */
    async enabled(agentId: string): Promise<boolean> {
      return Boolean((await row(agentId))?.enabled);
    },

    /** The Playwright session for a tool call, or why there is none. */
    async session(agentId: string): Promise<{ session: BrowserSession } | { error: string }> {
      const r = await row(agentId);
      // Alfred's own text (notes.ts): not screened. The two below embed outside errors and stay screened.
      if (!r?.enabled) return alfredOnly({ error: 'The browser is turned off. The user can turn it on in the agent\'s settings.' });
      if (busy.has(agentId) || r.status === 'creating') return alfredOnly({ error: 'The browser is starting; try again in a moment.' });
      if (r.status === 'error') return { error: `The browser has a problem: ${r.error ?? 'unknown'}. The user can restart it in settings.` };
      try {
        const s = await sessionOf(r);
        if (!s.connected) {
          await drop(agentId);
          return { session: await sessionOf(r) };
        }
        return { session: s };
      } catch (err) {
        return { error: `The browser can't be reached: ${errorText(err)}. The user can restart it in settings.` };
      }
    },

    /** Where the VNC proxy connects: browserd's view-only or interactive relay. 409 unless running. */
    async vncTarget(agentId: string, control: boolean): Promise<{ url: string; headers: Record<string, string> }> {
      const r = await row(agentId);
      if (!r?.enabled || busy.has(agentId) || r.status !== 'running') throw new BrowserError(409, 'The browser isn\'t running.');
      return { url: `${browserdUrl(r).replace(/^http/, 'ws')}/vnc/${control ? 'control' : 'view'}`, headers: auth(r) };
    },

    /** Whether the browser is on and running (Take Control needs it). */
    async running(agentId: string): Promise<boolean> {
      const r = await row(agentId);
      return Boolean(r?.enabled && !busy.has(agentId) && r.status === 'running');
    },

    async act(agentId: string, action: BrowserAction): Promise<BrowserState> {
      await assertAgent(agentId);
      if (busy.has(agentId)) throw new BrowserError(409, 'The browser is busy with another action; try again shortly.');
      switch (action) {
        case 'enable': {
          const api = await requireApi();
          const existing = await row(agentId);
          if (existing) await update(agentId, { enabled: true, status: 'creating', error: null });
          else {
            // A network left over from an earlier row may have another subnet.
            await api.removeNetwork(browserNetworkName(agentId)).catch(() => {});
            await insertRow(agentId, api);
          }
          background(agentId, 'enable', (a) => createContainer(a, agentId), api);
          break;
        }
        case 'restart': {
          const api = await requireApi();
          const r = await row(agentId);
          if (!r?.enabled) throw new BrowserError(409, 'The browser is off.');
          await update(agentId, { status: 'creating', error: null });
          background(
            agentId,
            'restart',
            async (a) => {
              await drop(agentId);
              await stop(a, agentId);
              await startExisting(a, r);
            },
            api,
          );
          break;
        }
        case 'reset': {
          const api = await requireApi();
          const r = await row(agentId);
          if (!r?.enabled) throw new BrowserError(409, 'The browser is off.');
          await update(agentId, { status: 'creating', error: null });
          background(
            agentId,
            'reset',
            async (a) => {
              await drop(agentId);
              await stop(a, agentId);
              await createContainer(a, agentId);
            },
            api,
          );
          break;
        }
        case 'delete-profile': {
          const api = await requireApi();
          const r = await row(agentId);
          if (!r?.enabled) throw new BrowserError(409, 'The browser is off.');
          await update(agentId, { status: 'creating', error: null });
          background(
            agentId,
            'delete profile',
            async (a) => {
              await drop(agentId);
              await a.removeContainer(browserContainerName(agentId));
              await a.removeVolume(profileVolumeName(agentId));
              await createContainer(a, agentId);
            },
            api,
          );
          break;
        }
        case 'disable': {
          const r = await row(agentId);
          if (!r) break;
          await drop(agentId);
          const d = docker();
          if ('api' in d) {
            try {
              await stop(d.api, agentId);
              await d.api.removeContainer(browserContainerName(agentId));
            } catch (err) {
              log(err, 'browser: removing the container failed');
            }
          }
          await update(agentId, { enabled: false, status: 'stopped', error: null, containerId: null });
          break;
        }
      }
      return this.state(agentId);
    },

    async startAll(): Promise<void> {
      await startAll(0);
    },

    /** Agent delete: container, network and profile volume. Resolves even when Docker can't be reached (logged). */
    async remove(agentId: string): Promise<void> {
      await drop(agentId);
      leases.current.forget(agentId);
      const r = await row(agentId);
      if (!r) return;
      await busy.get(agentId)?.catch(() => {});
      await drop(agentId);
      const d = docker();
      if ('error' in d) {
        log(new Error(d.error), `browser: can't remove the container, network and volume of agent ${agentId}`);
      } else {
        const steps: [string, () => Promise<void>][] = [
          ['container', () => d.api.removeContainer(browserContainerName(agentId))],
          ['network', () => d.api.removeNetwork(browserNetworkName(agentId))],
          ['volume', () => d.api.removeVolume(profileVolumeName(agentId))],
        ];
        for (const [what, step] of steps) {
          await step().catch((err) => log(err, `browser: removing the ${what} of agent ${agentId} failed`));
        }
      }
      await db.delete(agentBrowsers).where(eq(agentBrowsers.agentId, agentId));
    },

    settled(agentId: string): Promise<void> {
      return busy.get(agentId) ?? Promise.resolve();
    },

    /** Disconnects every Playwright connection (shutdown); the browsers keep running. */
    async disconnectAll(): Promise<void> {
      await Promise.all([...sessions.keys()].map((id) => drop(id)));
    },
  };
}

export type BrowserManager = ReturnType<typeof createBrowserManager>;

export const browsers: { current: BrowserManager } = { current: createBrowserManager() };

export function setBrowserManager(m: BrowserManager): void {
  browsers.current = m;
}
