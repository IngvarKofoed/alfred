/**
 * The connector interface (docs/specs/2026-12-23-connectors.md). A connector links one agent to
 * one outside service: the account the user connects in the agent's settings, and the tools the
 * agent gets from it. A connection has `settings` (non-secret, e.g. server names, returned by the
 * API) and `credentials` (the password, encrypted at rest; docs/specs/2026-12-23-email-connector.md).
 * Credentials are decrypted only inside the backend, for a ConnectionContext; they never enter a
 * prompt, a tool result or an API response.
 */
import type { ToolSet } from 'ai';
import type { RiskEntry } from '../risk.js';

export type Resource = {
  id: string;
  name: string;
  color?: string;
  writable: boolean;
  /** A mail folder's special use, e.g. `\Sent` or `\Trash` (email). */
  specialUse?: string;
};

export type Settings = Record<string, unknown>;

export type ConnectionContext<C = unknown, S = Settings> = {
  agentId: string;
  account: string;
  /** Non-secret settings, e.g. the Apple ID or the mail servers. */
  settings: S;
  /** Secret: decrypted for this call only. */
  credentials: Record<string, string>;
  config: C;
  signal?: AbortSignal;
};

/** `auth`: the service refused the login (401). `unreachable`: a network error or 5xx. */
export class ConnectorError extends Error {
  constructor(
    readonly kind: 'auth' | 'unreachable',
    message: string,
  ) {
    super(message);
  }
}

/** The card a gated call is approved from, computed in code from facts the connector looked up. */
export type CallCard = { summary: string; details?: Record<string, string> };
export type CallDescription = CallCard | { refuse: string };

/** One activity row in the chat for a connector call, e.g. "Read calendar" — "Thu 7 Jan". */
export type ConnectorActivity = { label: string; detail?: string };

/** A connection as stored, for `splitStored`. */
export type StoredParts = { settings: Settings; credentials?: Record<string, string>; account: string };

export interface Connector<Config = unknown, S = Settings> {
  /** e.g. `icloud_calendar`; every tool name starts with it. */
  kind: string;
  name: string;
  description: string;
  /** Results are written by others (e.g. emails, calendar invitations): untrusted content. */
  untrusted: boolean;
  /** Results are the user's data: web tools lock down once one reached the model. */
  private: boolean;
  /** Validates the settings the user entered; throws an Error whose message is a 400. Without it, any object is kept. */
  parseSettings?(raw: unknown): S;
  /** Tests settings and credentials; throws ConnectorError('auth' | 'unreachable', message). */
  connect(settings: S, credentials: Record<string, string>, signal?: AbortSignal): Promise<{ account: string }>;
  /**
   * Moves non-secret fields an earlier version kept in the encrypted credentials into settings
   * (run at startup). `credentials` is unset when they can't be decrypted. Returns undefined when
   * there's nothing to do, so running it again changes nothing.
   */
  splitStored?(stored: StoredParts): { settings: Settings; credentials?: Record<string, string> } | undefined;
  /** Things the user can allow, e.g. calendars. */
  resources?(ctx: ConnectionContext<Config, S>): Promise<Resource[]>;
  /** Validates the allowed-resources config; throws an Error whose message is a 400. */
  parseConfig(raw: unknown, resources: Resource[]): Config;
  /** The config of a new connection: `previous` (a reconnect) keeps what still exists. */
  initialConfig(resources: Resource[], previous?: unknown): Config;
  /** Whether the config allows anything; without that the agent gets no tools from it. */
  usable(config: Config): boolean;
  risk: Record<string, RiskEntry>;
  tools(ctx: ConnectionContext<Config, S>): ToolSet;
  describeCall?(tool: string, input: unknown, ctx: ConnectionContext<Config, S>): Promise<CallDescription>;
  /** The chat's activity row for a call; `output` is unset while it runs. */
  activity?(tool: string, input: unknown, output?: unknown): ConnectorActivity | undefined;
}

// biome-ignore lint: the registry holds connectors of any config type.
export type AnyConnector = Connector<any, any>;
