/**
 * Agent computers (docs/specs/2026-12-23-agent-computers.md): one persistent container per agent,
 * created when the user turns it on. Status, subnet, token and the workspace lock live in
 * Postgres (`agent_computers`); Docker is reached only through the socket proxy (docker.ts).
 */
import { randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { type AgentComputer, agentComputers, agents, type ComputerStatus } from '../db/schema.js';
import {
  AGENT_IMAGE,
  containerIp,
  containerName,
  containerSpec,
  ensureResolvConf,
  type DockerApi,
  type DockerConfig,
  dockerFromEnv,
  EXECD_PORT,
  MAX_SUBNETS,
  networkName,
  networkSpec,
  subnetNumber,
  subnetOf,
  volumeName,
} from './docker.js';
import { type ChangedFile, type ExecdClient, execdClient } from './execd.js';

type Log = (err: unknown, msg: string) => void;

export type ComputerAction = 'enable' | 'disable' | 'restart' | 'reset' | 'delete-workspace' | 'unlock' | 'unlock-delete';
export const LONG_ACTIONS: readonly ComputerAction[] = ['enable', 'restart', 'reset', 'delete-workspace'];

/** `GET /api/agents/:id/computer`. */
export type ComputerState = {
  available: boolean;
  reason: string | null;
  enabled: boolean;
  status: 'off' | ComputerStatus;
  error: string | null;
  workspacePrivate: boolean;
  workspaceLockedAt: string | null;
};

/** Thrown by the actions, with the HTTP status to answer. */
export class ComputerError extends Error {
  constructor(
    readonly code: 404 | 409 | 502,
    message: string,
  ) {
    super(message);
  }
}

export type ManagerOptions = {
  /** The Docker client, or why there is none; read once. */
  docker?: () => DockerConfig;
  /** Where the container's execd listens (tests point it at a fake). */
  execdUrl?: (row: AgentComputer) => string;
  healthTimeoutMs?: number;
  healthIntervalMs?: number;
  /** Startup: how often and how long to try again while Docker or the socket proxy is still coming up. */
  startRetryMs?: number;
  startRetries?: number;
  log?: Log;
};

const LABELS = (agentId: string) => ({ 'alfred.agent': agentId });
const newToken = () => randomBytes(32).toString('hex');
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createComputerManager(opts: ManagerOptions = {}) {
  const log: Log = opts.log ?? ((err, msg) => console.error(msg, err));
  const execdUrl = opts.execdUrl ?? ((row: AgentComputer) => `http://${containerIp(row.subnet)}:${EXECD_PORT}`);
  const healthTimeoutMs = opts.healthTimeoutMs ?? 60_000;
  const healthIntervalMs = opts.healthIntervalMs ?? 500;
  const startRetryMs = opts.startRetryMs ?? 10_000;
  const startRetries = opts.startRetries ?? 30;
  let dockerConfig: DockerConfig | undefined;
  const docker = (): DockerConfig => (dockerConfig ??= (opts.docker ?? dockerFromEnv)());
  /** Agents with a long action in progress. */
  const busy = new Map<string, Promise<void>>();
  /** Per agent, the last `withExecd` call: they run one after another, so two never start a container at once. */
  const execdChain = new Map<string, Promise<unknown>>();

  async function row(agentId: string): Promise<AgentComputer | undefined> {
    const [r] = await db.select().from(agentComputers).where(eq(agentComputers.agentId, agentId));
    return r;
  }

  async function update(agentId: string, patch: Partial<AgentComputer>): Promise<AgentComputer | undefined> {
    const [r] = await db
      .update(agentComputers)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(agentComputers.agentId, agentId))
      .returning();
    return r;
  }

  /** Docker when it's usable: set up, reachable, and the image built. */
  async function availability(): Promise<{ api: DockerApi } | { reason: string }> {
    const d = docker();
    if ('error' in d) return { reason: d.error };
    try {
      await d.api.ping();
    } catch (err) {
      return { reason: `Docker can't be reached through the socket proxy (${errorText(err)}). Is it running (docker compose up -d socket-proxy)?` };
    }
    try {
      if (!(await d.api.imageExists(AGENT_IMAGE))) {
        return { reason: `The agent image ${AGENT_IMAGE} is missing. Build it with: docker compose build agent-image` };
      }
    } catch (err) {
      return { reason: `Docker couldn't check the agent image (${errorText(err)}).` };
    }
    return { api: d.api };
  }

  async function requireApi(): Promise<DockerApi> {
    const a = await availability();
    if ('reason' in a) throw new ComputerError(409, a.reason);
    return a.api;
  }

  /**
   * Allocates the lowest free subnet and inserts the row; retries when another insert took it.
   * `taken`: subnets still held by Docker networks, e.g. of an agent deleted while Docker was down.
   */
  async function insertRow(agentId: string, taken: Set<number> = new Set()): Promise<AgentComputer> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const used = new Set(
        (await db.select({ subnet: agentComputers.subnet }).from(agentComputers)).map((r) => subnetNumber(r.subnet)).filter((n) => n !== undefined),
      );
      for (const n of taken) used.add(n);
      let n = 1;
      while (n <= MAX_SUBNETS && used.has(n)) n++;
      if (n > MAX_SUBNETS) throw new ComputerError(409, `All ${MAX_SUBNETS} agent networks are in use.`);
      try {
        const [r] = await db
          .insert(agentComputers)
          .values({ agentId, enabled: true, status: 'creating', subnet: subnetOf(n), token: newToken() })
          .onConflictDoNothing({ target: agentComputers.agentId })
          .returning();
        return r ?? (await row(agentId))!;
      } catch (err) {
        // The subnet was taken meanwhile: pick again.
        if (!/unique|duplicate/i.test(errorText(err))) throw err;
      }
    }
    throw new ComputerError(409, 'Couldn\'t allocate a network for the computer; try again.');
  }

  const clientOf = (r: AgentComputer): ExecdClient => execdClient(execdUrl(r), r.token);

  async function waitHealthy(r: AgentComputer): Promise<void> {
    const client = clientOf(r);
    const deadline = Date.now() + healthTimeoutMs;
    let last = '';
    for (;;) {
      try {
        const h = await client.health();
        if (h.ok) return;
      } catch (err) {
        last = errorText(err);
      }
      if (Date.now() >= deadline) throw new Error(`The computer didn't come up in time${last ? `: ${last}` : ''}.`);
      await sleep(healthIntervalMs);
    }
  }

  async function ensureNetwork(api: DockerApi, r: AgentComputer): Promise<void> {
    if (!(await api.networkExists(networkName(r.agentId)))) await api.createNetwork(networkSpec(r.agentId, r.subnet));
  }

  /** A new container from the image with a fresh token, started and healthy. The volume is kept. */
  async function createContainer(api: DockerApi, agentId: string): Promise<AgentComputer> {
    const r = (await update(agentId, { token: newToken() }))!;
    await api.removeContainer(containerName(agentId));
    await ensureNetwork(api, r);
    await api.createVolume(volumeName(agentId), LABELS(agentId));
    const id = await api.createContainer(containerSpec(agentId, r.token, r.subnet, ensureResolvConf()));
    await api.startContainer(containerName(agentId));
    await waitHealthy(r);
    return (await update(agentId, { containerId: id }))!;
  }

  /** Starts the existing container (or recreates a missing one) and waits for execd. */
  async function startExisting(api: DockerApi, r: AgentComputer): Promise<AgentComputer> {
    const c = await api.inspectContainer(containerName(r.agentId));
    if (!c.exists) return createContainer(api, r.agentId);
    await ensureNetwork(api, r);
    if (!c.running) await api.startContainer(containerName(r.agentId));
    await waitHealthy(r);
    return r;
  }

  /** Runs a long action in the background; its status reads `creating` until it ends. */
  function background(agentId: string, what: string, fn: (api: DockerApi) => Promise<unknown>, api: DockerApi): void {
    const p = (async () => {
      try {
        await fn(api);
        await update(agentId, { status: 'running', error: null });
      } catch (err) {
        log(err, `computer: ${what} failed`);
        await update(agentId, { status: 'error', error: errorText(err) }).catch((e) => log(e, 'computer: saving the error failed'));
      } finally {
        busy.delete(agentId);
      }
    })();
    busy.set(agentId, p);
  }

  function stateOf(r: AgentComputer | undefined, avail: { reason: string } | { api: DockerApi }): ComputerState {
    const reason = 'reason' in avail ? avail.reason : null;
    return {
      available: reason === null,
      reason,
      enabled: r?.enabled ?? false,
      status: r?.enabled ? r.status : 'off',
      error: r?.enabled ? r.error : null,
      workspacePrivate: r?.workspacePrivate ?? false,
      workspaceLockedAt: r?.workspaceLockedAt ? r.workspaceLockedAt.toISOString() : null,
    };
  }

  async function assertAgent(agentId: string) {
    const [a] = await db.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId));
    if (!a) throw new ComputerError(404, 'Agent not found');
  }

  /** The execd of the agent's container, started for the call when it isn't running. One call at a time per agent. */
  function withExecd<T>(agentId: string, fn: (client: ExecdClient) => Promise<T>): Promise<T> {
    const next = (execdChain.get(agentId) ?? Promise.resolve()).catch(() => {}).then(() => withExecdNow(agentId, fn));
    execdChain.set(agentId, next);
    void next
      .finally(() => {
        if (execdChain.get(agentId) === next) execdChain.delete(agentId);
      })
      .catch(() => {});
    return next;
  }

  /** Runs fn in the same per-agent queue as withExecd, without asking for a client. */
  function withExecdChain<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    const next = (execdChain.get(agentId) ?? Promise.resolve()).catch(() => {}).then(fn);
    execdChain.set(agentId, next);
    void next
      .finally(() => {
        if (execdChain.get(agentId) === next) execdChain.delete(agentId);
      })
      .catch(() => {});
    return next;
  }

  async function withExecdNow<T>(agentId: string, fn: (client: ExecdClient) => Promise<T>): Promise<T> {
    let r = await row(agentId);
    if (!r) throw new ComputerError(409, 'This agent has no computer.');
    if (busy.has(agentId)) throw new ComputerError(409, 'The computer is busy with another action; try again shortly.');
    // Running: use it as it is.
    if (r.enabled && r.status === 'running') {
      const up = await clientOf(r)
        .health()
        .then((h) => h.ok)
        .catch(() => false);
      if (up) return fn(clientOf(r));
    }
    const api = await requireApi();
    if (r.enabled) {
      r = await startExisting(api, r);
      await update(agentId, { status: 'running', error: null });
      return fn(clientOf(r));
    }
    // Off: a container just for this call, removed again after (the volume holds the files).
    r = await createContainer(api, agentId);
    try {
      return await fn(clientOf(r));
    } finally {
      await api.removeContainer(containerName(agentId)).catch((err) => log(err, 'computer: removing the temporary container failed'));
      await update(agentId, { containerId: null });
    }
  }

  async function startAll(attempt: number): Promise<void> {
    let rows = await db.select().from(agentComputers).where(eq(agentComputers.enabled, true));
    if (attempt > 0) rows = rows.filter((r) => r.status === 'error');
    if (!rows.length) return;
    const avail = await availability();
    if ('reason' in avail) {
      if (attempt === 0) log(new Error(avail.reason), 'computer: not starting agent computers');
      for (const r of rows) if (!busy.has(r.agentId)) await update(r.agentId, { status: 'error', error: avail.reason });
      // Not set up at all (no DOCKER_HOST) won't change without a restart; anything else may.
      if (!('error' in docker()) && attempt < startRetries) {
        setTimeout(() => void startAll(attempt + 1).catch((err) => log(err, 'computer: starting agent computers failed')), startRetryMs).unref();
      }
      return;
    }
    await Promise.all(
      rows.map(async (r) => {
        if (busy.has(r.agentId)) return;
        await update(r.agentId, { status: 'creating', error: null });
        background(r.agentId, 'start', (a) => startExisting(a, r), avail.api);
      }),
    );
  }

  return {
    /** The state for the settings page; reconciles the stored status with Docker's when it can. */
    async state(agentId: string): Promise<ComputerState> {
      let r = await row(agentId);
      const avail = await availability();
      if (r?.enabled && 'api' in avail && !busy.has(agentId) && (r.status === 'running' || r.status === 'stopped')) {
        try {
          const c = await avail.api.inspectContainer(containerName(agentId));
          const now: ComputerStatus = c.exists && c.running ? 'running' : 'stopped';
          if (now !== r.status) r = await update(agentId, { status: now });
        } catch (err) {
          log(err, 'computer: inspecting the container failed');
        }
      }
      // A long action in progress always reads `creating`, whatever Docker says meanwhile.
      if (r && busy.has(agentId)) r = { ...r, status: 'creating' };
      return stateOf(r, avail);
    },

    /** Whether the agent's computer is on: its answers get the workspace tools and 50 steps. */
    async enabled(agentId: string): Promise<boolean> {
      return Boolean((await row(agentId))?.enabled);
    },

    /** Private data was written to the workspace. */
    async locked(agentId: string): Promise<boolean> {
      return Boolean((await row(agentId))?.workspacePrivate);
    },

    /** Marks the workspace private; keeps the first lock time, so Unlock lists everything since. */
    async markPrivate(agentId: string): Promise<void> {
      await db
        .update(agentComputers)
        .set({ workspacePrivate: true, workspaceLockedAt: sql`coalesce(${agentComputers.workspaceLockedAt}, now())`, updatedAt: new Date() })
        .where(eq(agentComputers.agentId, agentId));
    },

    /** The execd client for an answer's tool call, or why there is none. */
    async client(agentId: string): Promise<{ client: ExecdClient } | { error: string }> {
      const r = await row(agentId);
      if (!r?.enabled) return { error: 'The computer is turned off. The user can turn it on in the agent\'s settings.' };
      if (busy.has(agentId) || r.status === 'creating') return { error: 'The computer is starting; try again in a moment.' };
      if (r.status === 'error') return { error: `The computer has a problem: ${r.error ?? 'unknown'}. The user can restart it in settings.` };
      return { client: clientOf(r) };
    },

    /**
     * The execd client for the Files dialog (docs/specs/2026-12-23-workspace-files.md): only while
     * the computer is running. Never starts a container; a 409 otherwise.
     */
    async runningClient(agentId: string): Promise<ExecdClient> {
      const r = await row(agentId);
      if (!r?.enabled || busy.has(agentId) || r.status !== 'running') {
        throw new ComputerError(409, 'The computer isn\'t running. Turn it on to browse its files.');
      }
      return clientOf(r);
    },

    /**
     * One action from the settings page. Long ones (enable, restart, reset, delete-workspace)
     * return at once with status `creating` and continue in the background.
     */
    async act(agentId: string, action: ComputerAction): Promise<ComputerState> {
      await assertAgent(agentId);
      if (busy.has(agentId) && action !== 'unlock') throw new ComputerError(409, 'The computer is busy with another action; try again shortly.');
      switch (action) {
        case 'enable': {
          const api = await requireApi();
          const existing = await row(agentId);
          if (existing) await update(agentId, { enabled: true, status: 'creating', error: null });
          else {
            // A network left over from an earlier row may have another subnet.
            await api.removeNetwork(networkName(agentId)).catch(() => {});
            const taken = new Set((await api.alfredSubnets()).map(subnetNumber).filter((n) => n !== undefined));
            await insertRow(agentId, taken);
          }
          background(agentId, 'enable', (a) => createContainer(a, agentId), api);
          break;
        }
        case 'restart': {
          const api = await requireApi();
          const r = await row(agentId);
          if (!r?.enabled) throw new ComputerError(409, 'The computer is off.');
          await update(agentId, { status: 'creating', error: null });
          background(
            agentId,
            'restart',
            async (a) => {
              await a.stopContainer(containerName(agentId));
              await startExisting(a, r);
            },
            api,
          );
          break;
        }
        case 'reset': {
          const api = await requireApi();
          const r = await row(agentId);
          if (!r?.enabled) throw new ComputerError(409, 'The computer is off.');
          await update(agentId, { status: 'creating', error: null });
          background(agentId, 'reset', (a) => createContainer(a, agentId), api);
          break;
        }
        case 'delete-workspace': {
          const api = await requireApi();
          const r = await row(agentId);
          if (!r?.enabled) throw new ComputerError(409, 'The computer is off.');
          await update(agentId, { status: 'creating', error: null });
          background(
            agentId,
            'delete workspace',
            async (a) => {
              await a.removeContainer(containerName(agentId));
              await a.removeVolume(volumeName(agentId));
              // The private data went with the files.
              await update(agentId, { workspacePrivate: false, workspaceLockedAt: null });
              await createContainer(a, agentId);
            },
            api,
          );
          break;
        }
        case 'disable': {
          const r = await row(agentId);
          if (!r) break;
          const d = docker();
          if ('api' in d) {
            try {
              await d.api.removeContainer(containerName(agentId));
            } catch (err) {
              log(err, 'computer: removing the container failed');
            }
          }
          await update(agentId, { enabled: false, status: 'stopped', error: null, containerId: null });
          break;
        }
        case 'unlock':
          await update(agentId, { workspacePrivate: false, workspaceLockedAt: null });
          break;
        case 'unlock-delete': {
          const r = await row(agentId);
          if (r?.workspacePrivate && r.workspaceLockedAt) {
            const since = r.workspaceLockedAt;
            await withExecd(agentId, async (c) => {
              // execd lists at most 1,000 at a time: go on until nothing changed is left.
              for (let round = 0; ; round++) {
                const { files, truncated } = await c.changed(since);
                if (files.length) await c.delete(files.map((f) => f.path));
                if (!truncated) return;
                if (round >= 100) throw new ComputerError(502, 'Too many changed files to delete; the workspace stays locked.');
              }
            });
            // Data an approved command left outside /workspace (/tmp, the root filesystem) isn't
            // listed: a fresh container, as with Reset, wipes it. A computer that's off already
            // got a temporary container, removed again above.
            const now = await row(agentId);
            if (now?.enabled) {
              const api = await requireApi();
              await withExecdChain(agentId, () => createContainer(api, agentId));
              await update(agentId, { status: 'running', error: null });
            }
          }
          await update(agentId, { workspacePrivate: false, workspaceLockedAt: null });
          break;
        }
      }
      return this.state(agentId);
    },

    /** The files changed since the workspace was locked, for the Unlock dialog; [] when it isn't locked. */
    async lockedFiles(agentId: string): Promise<ChangedFile[]> {
      await assertAgent(agentId);
      const r = await row(agentId);
      if (!r?.workspacePrivate || !r.workspaceLockedAt) return [];
      const since = r.workspaceLockedAt;
      return withExecd(agentId, async (c) => (await c.changed(since)).files);
    },

    /**
     * Startup: starts the containers of enabled agents (recreating missing ones). Never throws.
     * When Docker or the socket proxy isn't up yet (at boot), the computers read `error` and
     * startup tries again for a while, then starts those still in `error`.
     */
    async startAll(): Promise<void> {
      await startAll(0);
    },

    /** Agent delete: container, network and volume. Resolves even when Docker can't be reached (logged). */
    async remove(agentId: string): Promise<void> {
      const r = await row(agentId);
      if (!r) return;
      await busy.get(agentId)?.catch(() => {});
      const d = docker();
      if ('error' in d) {
        log(new Error(d.error), `computer: can't remove the container, network and volume of agent ${agentId}`);
      } else {
        // Each one on its own, so a failed container removal still removes the network and volume.
        const steps: [string, () => Promise<void>][] = [
          ['container', () => d.api.removeContainer(containerName(agentId))],
          ['network', () => d.api.removeNetwork(networkName(agentId))],
          ['volume', () => d.api.removeVolume(volumeName(agentId))],
        ];
        for (const [what, step] of steps) {
          await step().catch((err) => log(err, `computer: removing the ${what} of agent ${agentId} failed`));
        }
      }
      await db.delete(agentComputers).where(eq(agentComputers.agentId, agentId));
    },

    /** Resolves when the agent's long action (if any) has ended. For tests and shutdown. */
    settled(agentId: string): Promise<void> {
      return busy.get(agentId) ?? Promise.resolve();
    },
  };
}

export type ComputerManager = ReturnType<typeof createComputerManager>;

/** The backend's manager; tests replace it with one on a fake Docker. */
export const computers: { current: ComputerManager } = { current: createComputerManager() };

export function setComputerManager(m: ComputerManager): void {
  computers.current = m;
}
