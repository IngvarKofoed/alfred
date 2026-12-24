/**
 * Connections: one agent's account on a connector (docs/specs/2026-12-23-connectors.md). Storing
 * and testing them, their status (`ok`, `reconnect`, `unreachable`), and the tools an answer
 * gets from them. A connector tool loads its connection when it runs, so it always sees the
 * current config and status, and fails cleanly when the connection was removed or changed.
 */
import { tool, type ToolSet } from 'ai';
import { and, eq, ne } from 'drizzle-orm';
import { db } from '../db/client.js';
import { agents, type Connection, connections, type ConnectionStatus } from '../db/schema.js';
import { alfredOnly } from '../notes.js';
import { sendPush } from '../notify.js';
import type { ConnectorFlags } from '../runner.js';
import { decrypt, encrypt } from '../secrets.js';
import { canMixTools } from '../tools.js';
import { getConnector } from './index.js';
import { type AnyConnector, type CallDescription, type ConnectionContext, ConnectorError, type Resource } from './types.js';

type Log = (err: unknown, msg: string) => void;
let log: Log = (err, msg) => console.error(msg, err);
export function setConnectionLog(l: Log): void {
  log = l;
}

export type ConnectionJson = {
  kind: string;
  account: string;
  /** Non-secret settings (e.g. `{ username }`, the mail servers). Credentials are never returned. */
  settings: Record<string, unknown>;
  status: ConnectionStatus;
  error: string | null;
  config: unknown;
  verifiedAt: Date | null;
};

export const connectionJson = (c: Connection): ConnectionJson => ({
  kind: c.kind,
  account: c.account,
  settings: c.settings && typeof c.settings === 'object' ? c.settings : {},
  status: c.status,
  error: c.error,
  config: c.config,
  verifiedAt: c.verifiedAt,
});

/** What the answer's flags are set by: untrusted content (memory guard) and private data (web lockdown). */
export type ContentFlags = {
  untrusted: { seen: boolean };
  priv: { seen: boolean };
  /** A result of an untrusted or private connector reached the answer: chat gates create_task and update_task. */
  connector?: { seen: boolean };
};

/** A connection an answer runs with: tools pinned to this account. */
export type Pinned = { kind: string; account: string };

export const reconnectText = (c: Pick<AnyConnector, 'name'>) => `${c.name} needs reconnecting in settings.`;
export const removedText = (c: Pick<AnyConnector, 'name'>) => `The ${c.name} connection was removed or changed while waiting.`;
const LOST_KEY = 'The stored password can no longer be decrypted (the encryption key changed). Reconnect.';

export async function getConnection(agentId: string, kind: string): Promise<Connection | undefined> {
  const [row] = await db.select().from(connections).where(and(eq(connections.agentId, agentId), eq(connections.kind, kind)));
  return row;
}

/** Credentials of a connection, or undefined when they can't be decrypted (a lost key). */
function credentialsOf(row: Connection): Record<string, string> | undefined {
  try {
    return JSON.parse(decrypt(row.credentials)) as Record<string, string>;
  } catch {
    return undefined;
  }
}

/**
 * Sets a connection's status. Going to `reconnect` sends one push; it isn't repeated while the
 * status stays `reconnect`.
 */
export async function setStatus(row: Pick<Connection, 'id' | 'agentId' | 'kind'>, status: ConnectionStatus, error: string | null): Promise<void> {
  if (status === 'reconnect') {
    const changed = await db
      .update(connections)
      .set({ status, error })
      .where(and(eq(connections.id, row.id), ne(connections.status, 'reconnect')))
      .returning({ id: connections.id });
    if (!changed.length) return;
    const [agent] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, row.agentId));
    const name = getConnector(row.kind)?.name ?? row.kind;
    void sendPush({ title: `${name} needs reconnecting`, body: agent?.name ?? '', url: `/#/a/${row.agentId}/settings` }).catch((err) =>
      log(err, 'push failed'),
    );
    return;
  }
  await db
    .update(connections)
    .set({ status, error, ...(status === 'ok' ? { verifiedAt: new Date() } : {}) })
    .where(eq(connections.id, row.id));
}

/** Records what a call's failure says about the connection; returns the text the agent gets. */
async function failure(row: Connection, connector: AnyConnector, err: unknown): Promise<string | undefined> {
  if (!(err instanceof ConnectorError)) return undefined;
  if (err.kind === 'auth') {
    await setStatus(row, 'reconnect', err.message);
    return reconnectText(connector);
  }
  await setStatus(row, 'unreachable', err.message);
  return err.message;
}

async function succeeded(row: Connection): Promise<void> {
  if (row.status !== 'ok') await setStatus(row, 'ok', null);
}

/** The agent's connections; one whose credentials can't be decrypted shows as `reconnect`. */
export async function listConnections(agentId: string): Promise<ConnectionJson[]> {
  const rows = await db.select().from(connections).where(eq(connections.agentId, agentId)).orderBy(connections.createdAt);
  const out: ConnectionJson[] = [];
  for (const row of rows) {
    if (row.status !== 'reconnect' && !credentialsOf(row)) {
      await setStatus(row, 'reconnect', LOST_KEY);
      out.push(connectionJson({ ...row, status: 'reconnect', error: LOST_KEY }));
    } else out.push(connectionJson(row));
  }
  return out;
}

function contextOf<C>(row: Connection, credentials: Record<string, string>, signal?: AbortSignal): ConnectionContext<C> {
  return { agentId: row.agentId, account: row.account, settings: row.settings ?? {}, credentials, config: row.config as C, signal };
}

/** Thrown by the API helpers below, with the HTTP status to answer. */
export class ConnectionApiError extends Error {
  constructor(
    readonly code: 400 | 404 | 502,
    message: string,
    readonly status?: ConnectionStatus,
  ) {
    super(message);
  }
}

/** What PUT sends: a missing part keeps the stored one (docs/specs/2026-12-23-email-connector.md). */
export type ConnectInput = { settings?: Record<string, unknown>; credentials?: Record<string, string> };

/**
 * Tests the login with the given settings and credentials, a missing part taken from the stored
 * connection, and creates or replaces the connection. On a reconnect to the same account, ticks
 * for resources that still exist are kept; another account starts from the defaults. A failed
 * login or an invalid setting changes nothing.
 */
export async function connect(
  agentId: string,
  connector: AnyConnector,
  input: ConnectInput,
  opts: { onSettingsChanged?: () => Promise<unknown> } = {},
): Promise<{ connection: ConnectionJson; resources: Resource[] }> {
  const existing = await getConnection(agentId, connector.kind);
  const rawSettings = input.settings ?? existing?.settings;
  if (!rawSettings) throw new ConnectionApiError(400, 'settings are required for a new connection.');
  let settings: Record<string, unknown>;
  try {
    settings = connector.parseSettings ? connector.parseSettings(rawSettings) : rawSettings;
  } catch (err) {
    throw new ConnectionApiError(400, err instanceof Error ? err.message : String(err));
  }
  const credentials = input.credentials ?? (existing ? credentialsOf(existing) : undefined);
  if (!credentials) {
    throw new ConnectionApiError(400, existing ? 'The stored password can no longer be decrypted. Enter it again.' : 'credentials are required for a new connection.');
  }
  let account: string;
  let resources: Resource[] = [];
  try {
    ({ account } = await connector.connect(settings, credentials));
    if (connector.resources) {
      resources = await connector.resources({ agentId, account, settings, credentials, config: connector.initialConfig([]) });
    }
  } catch (err) {
    if (err instanceof ConnectorError) throw new ConnectionApiError(err.kind === 'auth' ? 400 : 502, err.message);
    throw err;
  }
  // Ticks never carry over to another account (another mailbox or Apple ID).
  const previous = existing && existing.account === account ? existing.config : undefined;
  const config = connector.initialConfig(resources, previous) as unknown;
  const values = {
    account,
    settings,
    credentials: encrypt(JSON.stringify(credentials)),
    config,
    status: 'ok' as const,
    error: null,
    verifiedAt: new Date(),
  };
  const [row] = await db
    .insert(connections)
    .values({ agentId, kind: connector.kind, ...values })
    .onConflictDoUpdate({ target: [connections.agentId, connections.kind], set: values })
    .returning();
  // Changed settings (e.g. another From address or server) make a waiting card stale.
  if (existing && stableJson(existing.settings ?? {}) !== stableJson(settings)) await opts.onSettingsChanged?.();
  return { connection: connectionJson(row!), resources };
}

/** JSON with sorted keys, to compare settings whatever order they were stored in. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** The resources the user can allow, e.g. the account's calendars. */
export async function resourcesOf(agentId: string, connector: AnyConnector): Promise<Resource[]> {
  const row = await getConnection(agentId, connector.kind);
  if (!row) throw new ConnectionApiError(404, `${connector.name} isn't connected.`);
  if (!connector.resources) return [];
  const credentials = credentialsOf(row);
  if (!credentials) {
    await setStatus(row, 'reconnect', LOST_KEY);
    throw new ConnectionApiError(502, LOST_KEY, 'reconnect');
  }
  try {
    const r = await connector.resources(contextOf(row, credentials));
    await succeeded(row);
    return r;
  } catch (err) {
    const text = await failure(row, connector, err);
    if (text === undefined) throw err;
    const [now] = await db.select({ status: connections.status }).from(connections).where(eq(connections.id, row.id));
    throw new ConnectionApiError(502, err instanceof Error ? err.message : text, now?.status);
  }
}

/** Saves the allowed-resources config, checked against the service's current resources. */
export async function setConfig(agentId: string, connector: AnyConnector, raw: unknown): Promise<ConnectionJson> {
  const row = await getConnection(agentId, connector.kind);
  if (!row) throw new ConnectionApiError(404, `${connector.name} isn't connected.`);
  const resources = await resourcesOf(agentId, connector);
  let config: unknown;
  try {
    config = connector.parseConfig(raw, resources);
  } catch (err) {
    throw new ConnectionApiError(400, err instanceof Error ? err.message : String(err));
  }
  const [updated] = await db.update(connections).set({ config }).where(eq(connections.id, row.id)).returning();
  return connectionJson(updated!);
}

/**
 * Startup: moves non-secret fields that earlier versions kept in the encrypted credentials into
 * `settings` (iCloud's Apple ID), re-encrypting what stays secret. Idempotent: a connection
 * already split is left alone. Returns how many connections changed.
 */
export async function splitStoredConnections(): Promise<number> {
  let changed = 0;
  for (const row of await db.select().from(connections)) {
    const connector = getConnector(row.kind);
    if (!connector?.splitStored) continue;
    const credentials = credentialsOf(row);
    const settings = row.settings && typeof row.settings === 'object' ? row.settings : {};
    const split = connector.splitStored({ settings, credentials, account: row.account });
    if (!split) continue;
    await db
      .update(connections)
      .set({ settings: split.settings, ...(split.credentials ? { credentials: encrypt(JSON.stringify(split.credentials)) } : {}) })
      .where(eq(connections.id, row.id));
    changed++;
  }
  return changed;
}

export async function removeConnection(agentId: string, kind: string): Promise<void> {
  await db.delete(connections).where(and(eq(connections.agentId, agentId), eq(connections.kind, kind)));
}

// ---------------------------------------------------------------------------
// Tools for an answer

/** The connections an answer gets tools from: those whose config allows something, whatever their status. */
export async function answerConnections(agentId: string): Promise<Pinned[]> {
  const rows = await db.select().from(connections).where(eq(connections.agentId, agentId)).orderBy(connections.createdAt);
  return rows.filter((r) => getConnector(r.kind)?.usable(r.config)).map((r) => ({ kind: r.kind, account: r.account }));
}

/** The connectors behind a list of connections. */
export function connectorsOf(pinned: Pinned[]): AnyConnector[] {
  return pinned.map((p) => getConnector(p.kind)).filter((c): c is AnyConnector => Boolean(c));
}

type Live = { row: Connection; ctx: ConnectionContext } | { error: string };

/** The pinned connection as it is now, ready to call. */
async function live(agentId: string, connector: AnyConnector, account: string, signal?: AbortSignal): Promise<Live> {
  const row = await getConnection(agentId, connector.kind);
  if (!row || row.account !== account) return { error: removedText(connector) };
  if (row.status === 'reconnect') return { error: reconnectText(connector) };
  const credentials = credentialsOf(row);
  if (!credentials) {
    await setStatus(row, 'reconnect', LOST_KEY);
    return { error: reconnectText(connector) };
  }
  return { row, ctx: contextOf(row, credentials, signal) };
}

const resultError = (out: unknown): string | undefined => {
  const e = out && typeof out === 'object' ? (out as { error?: unknown }).error : undefined;
  return typeof e === 'string' ? e : undefined;
};

type Exec = (input: unknown, options: { toolCallId: string; abortSignal?: AbortSignal; messages?: unknown }) => unknown;

/**
 * The tools of the given connections. Each call loads its connection, runs the connector's tool
 * with it, records status changes, and sets the answer's untrusted/private flags on success.
 * Tools are defined even without a connection (a resume after it was removed): they then return
 * a clear error.
 */
export function connectorTools(agentId: string, pinned: Pinned[], flags: ContentFlags): ToolSet | undefined {
  const out: ToolSet = {};
  for (const p of pinned) {
    const connector = getConnector(p.kind);
    if (!connector) continue;
    const defs = connector.tools({ agentId, account: p.account, settings: {}, credentials: {}, config: connector.initialConfig([]) });
    for (const [name, def] of Object.entries(defs)) {
      out[name] = tool({
        ...(def as object),
        execute: async (input: unknown, options: Parameters<Exec>[1]) => {
          const l = await live(agentId, connector, p.account, options.abortSignal);
          if ('error' in l) return alfredOnly({ error: l.error });
          const exec = (connector.tools(l.ctx)[name] as { execute?: Exec } | undefined)?.execute;
          if (!exec) return alfredOnly({ error: `Unknown tool ${name}.` });
          let result: unknown;
          try {
            result = await exec(input, options);
          } catch (err) {
            if (options.abortSignal?.aborted) throw err;
            const text = await failure(l.row, connector, err);
            return { error: text ?? (err instanceof Error ? err.message : String(err)) };
          }
          await succeeded(l.row);
          if (!resultError(result)) {
            if (connector.untrusted) flags.untrusted.seen = true;
            if (connector.private) flags.priv.seen = true;
            if (flags.connector && (connector.untrusted || connector.private)) flags.connector.seen = true;
          }
          return result;
        },
      } as never) as ToolSet[string];
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** Looks up the card for a gated connector call, or a refusal; undefined for other tools. */
export type Describer = (toolName: string, input: unknown, signal?: AbortSignal) => Promise<CallDescription> | undefined;

export function connectorDescriber(agentId: string, pinned: Pinned[]): Describer {
  return (toolName, input, signal) => {
    const p = pinned.find((x) => getConnector(x.kind) && Object.hasOwn(getConnector(x.kind)!.risk, toolName));
    const connector = p && getConnector(p.kind);
    if (!p || !connector?.describeCall) return undefined;
    return (async (): Promise<CallDescription> => {
      const l = await live(agentId, connector, p.account, signal);
      if ('error' in l) return { refuse: l.error };
      try {
        const d = await connector.describeCall!(toolName, input, l.ctx);
        await succeeded(l.row);
        return d;
      } catch (err) {
        const text = await failure(l.row, connector, err);
        return { refuse: text ?? `couldn't look it up: ${err instanceof Error ? err.message : String(err)}` };
      }
    })();
  };
}

/** The connections a new answer gets tools from; none when the model can't mix provider tools with ours. */
export async function answerPins(agent: { id: string; provider: string; model: string }): Promise<Pinned[]> {
  return canMixTools(agent.provider, agent.model) ? answerConnections(agent.id) : [];
}

/** What the connections' results are, for the preamble. */
export function connectorFlags(pinned: Pinned[]): ConnectorFlags {
  const cs = connectorsOf(pinned);
  return { untrusted: cs.some((c) => c.untrusted), private: cs.some((c) => c.private) };
}
