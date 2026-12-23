/**
 * The connector interface (docs/specs/2026-12-23-connectors.md). A connector links one agent to
 * one outside service: the account the user connects in the agent's settings, and the tools the
 * agent gets from it. Credentials are decrypted only inside the backend, for a
 * ConnectionContext; they never enter a prompt, a tool result or an API response.
 */
import type { ToolSet } from 'ai';
import type { RiskEntry } from '../risk.js';

export type Resource = { id: string; name: string; color?: string; writable: boolean };

export type ConnectionContext<C = unknown> = {
  agentId: string;
  account: string;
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

export interface Connector<Config = unknown> {
  /** e.g. `icloud_calendar`; every tool name starts with it. */
  kind: string;
  name: string;
  description: string;
  /** Results are written by others (e.g. calendar invitations): untrusted content. */
  untrusted: boolean;
  /** Results are the user's data: web tools lock down once one reached the model. */
  private: boolean;
  /** Tests the credentials; throws ConnectorError('auth' | 'unreachable', message). */
  connect(credentials: Record<string, string>, signal?: AbortSignal): Promise<{ account: string }>;
  /** Things the user can allow, e.g. calendars. */
  resources?(ctx: ConnectionContext<Config>): Promise<Resource[]>;
  /** Validates the allowed-resources config; throws an Error whose message is a 400. */
  parseConfig(raw: unknown, resources: Resource[]): Config;
  /** The config of a new connection: `previous` (a reconnect) keeps what still exists. */
  initialConfig(resources: Resource[], previous?: unknown): Config;
  /** Whether the config allows anything; without that the agent gets no tools from it. */
  usable(config: Config): boolean;
  risk: Record<string, RiskEntry>;
  tools(ctx: ConnectionContext<Config>): ToolSet;
  describeCall?(tool: string, input: unknown, ctx: ConnectionContext<Config>): Promise<CallDescription>;
  /** The chat's activity row for a call; `output` is unset while it runs. */
  activity?(tool: string, input: unknown, output?: unknown): ConnectorActivity | undefined;
}

// biome-ignore lint: the registry holds connectors of any config type.
export type AnyConnector = Connector<any>;
