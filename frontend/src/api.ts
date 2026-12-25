import type { UIMessage } from 'ai';

export type Agent = {
  id: string;
  name: string;
  instructions: string;
  provider: string;
  model: string;
  level: string;
  webAccess: boolean;
  /** A Lucide name from agentIcons.ts; null draws the letter (docs/specs/2026-12-24-choose-an-icon-and-colour-for-each-agent.md). */
  icon: string | null;
  /** The tile's hue, 0–359; null is hashed from the id. */
  hue: number | null;
  /** Tools raised above their default level. */
  toolRisk: Record<string, RiskLevel>;
  /** Only in the agent list: approvals waiting for a decision. */
  pendingApprovals?: number;
  /** Cap on task runs per day. A Postgres numeric, so it may arrive as a string. */
  dailyBudgetUsd: number | string;
  /** Only in the agent list: when the newest message was written. */
  lastMessageAt?: string | null;
  /** Only in the agent list: an assistant message newer than when the chat was last seen. */
  unread?: boolean;
  /** Only in the agent list: the agent has asked the user to take over its browser. */
  takeoverRequested?: boolean;
  seenAt?: string | null;
  /** Untrusted-text screening (docs/specs/2026-12-24-screen-untrusted-text-before-the-agent-r.md). */
  screening: boolean;
  /** Also check URLs, typed text and commands for private data before they leave. Needs screening. */
  screenOutgoing: boolean;
  zoneDefaultsAt: string | null;
  screenerProvider: string | null;
  screenerModel: string | null;
  /** The second opinion on every flag; all null means Default (docs/specs/2026-12-24-fewer-false-flags-from-the-screener.md). */
  secondProvider: string | null;
  secondModel: string | null;
  secondLevel: string | null;
  /** When screening was last turned on. */
  screeningSince: string | null;
  /** Voice input's speech-to-text model; both null is Off (docs/specs/2026-12-25-voice-input-in-chat.md). */
  sttProvider: string | null;
  sttModel: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AgentInput = Pick<Agent, 'name' | 'instructions' | 'provider' | 'model' | 'level' | 'webAccess' | 'icon' | 'hue'> & {
  dailyBudgetUsd: number;
  toolRisk?: Record<string, RiskLevel>;
  /** Sent as a pair: both null is Off. Left out, the stored pair stays. */
  sttProvider?: string | null;
  sttModel?: string | null;
};

export type ScreeningInput = {
  screening: boolean;
  screenOutgoing?: boolean;
  screenerProvider: string | null;
  screenerModel: string | null;
  /** Null (all three): Default, the screener's model at its highest level or the next pricier keyed model. */
  secondProvider?: string | null;
  secondModel?: string | null;
  secondLevel?: string | null;
};

/** Least strict first. */
export const RISK_LEVELS = ['read', 'write-local', 'consequential'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export type Tool = {
  name: string;
  /** The default level. */
  level: RiskLevel;
  description: string;
  /** False for tools the provider runs, which can't require approval. */
  gateable: boolean;
  /** The connector's kind, on tools that come from one. */
  connector?: string;
};

export type ConnectorInfo = { kind: string; name: string; description: string };

/** One agent's account on a connector. Credentials are never sent to the browser. */
export type Connection = {
  kind: string;
  account: string;
  status: 'ok' | 'reconnect' | 'unreachable';
  error: string | null;
  /** Shaped by the connector; its settings component knows the type. */
  config: unknown;
  /** The non-secret settings it connected with, e.g. server names. Shaped by the connector. */
  settings: Record<string, unknown>;
  verifiedAt: string | null;
};

/** The agent's computer (docs/specs/2026-12-23-agent-computers.md). */
export type ComputerState = {
  /** False when Docker or the agent image is missing; `reason` says which. */
  available: boolean;
  reason: string | null;
  enabled: boolean;
  status: 'off' | 'creating' | 'running' | 'stopped' | 'error';
  error: string | null;
  /** Private data was written to the workspace: commands need approval until unlocked. */
  workspacePrivate: boolean;
  workspaceLockedAt: string | null;
};

export type ComputerAction =
  | 'enable'
  | 'disable'
  | 'restart'
  | 'reset'
  | 'delete-workspace'
  | 'unlock'
  | 'unlock-delete';

/** The agent's browser (docs/specs/2026-12-23-agent-browser.md). */
export type BrowserState = {
  /** False when Docker or the browser image is missing; `reason` says which. */
  available: boolean;
  reason: string | null;
  enabled: boolean;
  status: 'off' | 'creating' | 'running' | 'stopped' | 'error';
  error: string | null;
  /**
   * Who may drive the browser. `expiresAt`: when your control returns by itself without input.
   * `ended`: why your control last ended by itself (10 minutes without input, or the Browser view
   * away for 30 seconds), until the next Take Control.
   */
  lease: {
    holder: 'none' | 'agent' | 'user';
    since: string | null;
    expiresAt: string | null;
    ended: { reason: 'idle' | 'left'; at: string } | null;
  };
  /** The agent asked you to take over. */
  takeoverRequested: boolean;
};

export type BrowserAction = 'enable' | 'disable' | 'restart' | 'reset' | 'delete-profile';

/** Take or return control, or report that you're still using it. */
export type LeaseRequest = { take: boolean } | { activity: true };

/** The browser's picture, as raw RFB over a WebSocket. */
export function browserVncUrl(agentId: string): string {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${location.host}/api/agents/${agentId}/browser/vnc`;
}

/** A workspace file changed since the lock. */
export type LockedFile = { path: string; size: number; modifiedAt: string };

/** An entry in a workspace folder. */
export type WorkspaceEntry = { name: string; type: 'file' | 'dir' | 'symlink' | 'other'; size: number; modifiedAt: string };
export type WorkspaceListing = { path: string; entries: WorkspaceEntry[]; truncated: boolean };
/** A text file's preview. */
export type WorkspaceText = { path: string; content: string; totalChars: number; truncated: boolean; binary: boolean };

/** An image the agent put in an answer. */
export function shownUrl(agentId: string, fileId: string): string {
  return `/api/agents/${agentId}/shown/${encodeURIComponent(fileId)}`;
}

/** A workspace file's bytes; `path` is relative to /workspace. */
export function workspaceFileUrl(agentId: string, path: string, download = false): string {
  return `/api/agents/${agentId}/computer/file?path=${encodeURIComponent(path)}${download ? '&download=1' : ''}`;
}

/** What a mail server says a folder is for. */
export type SpecialUse = '\\Inbox' | '\\Sent' | '\\Trash' | '\\Drafts' | '\\Junk' | '\\Archive';

/** Something on the account the agent can be allowed to use, e.g. a calendar or a mail folder. */
export type ConnectorResource = { id: string; name: string; color?: string; writable: boolean; specialUse?: SpecialUse };

export type ApprovalStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'cancelled'
  | 'executing'
  | 'done'
  | 'failed'
  | 'refused';

/** A tool call that needs your decision, as a part of the answer that made it. */
export type ApprovalData = {
  approvalId: string;
  toolName: string;
  input: unknown;
  summary: string;
  /** Facts the connector looked up about the target. */
  details?: Record<string, string> | null;
  status: ApprovalStatus;
  reason?: string | null;
  /** The screener flagged the text this call returned; the card loads the verdict by this id. */
  screeningId?: string;
};

/** One check's verdict on one chunk. `quoteAt`/`quoteLength`: the matched span in the whole `text`, absent when the quote wasn't found. */
export type CheckVerdict = { verdict: 'pass' | 'flag'; reason: string; failed?: boolean; quote?: string; quoteAt?: number; quoteLength?: number };
/** The screener's verdict on one chunk, plus the second opinion's when the screener flagged it. */
export type ChunkVerdict = CheckVerdict & { second?: CheckVerdict };

/** The second opinion of a screening; null when nothing was flagged (or the row is from before second opinions). */
export type SecondOpinion = {
  provider: string;
  model: string;
  level: string;
  verdict: 'pass' | 'flag';
  reason: string;
  /** The second check's quote for the reported chunk; null when it gave none. */
  quote: string | null;
  /** Matched span in `text`; null when not found or no quote. */
  quoteAt: number | null;
  quoteLength: number | null;
  failed: boolean;
  /** The second check's share of `cost`. */
  cost: number | null;
};

/**
 * Quote fields of a screening: the first screener's quote for the reported chunk. `quoteFound`
 * null: no quote (a pass, a failure flag, an old row); false: a quote that isn't in the text.
 */
export type ScreeningQuote = {
  quote: string | null;
  quoteFound: boolean | null;
  quoteAt: number | null;
  quoteLength: number | null;
  second: SecondOpinion | null;
};

/** One screening, with the text as the screener read it. */
export type ScreeningJson = {
  id: string;
  direction: 'in' | 'out';
  provider: string;
  model: string;
  verdict: 'pass' | 'flag';
  reason: string;
  failed: boolean;
  chunks: number;
  /** 1-based. */
  flaggedChunk: number | null;
  chunkVerdicts: ChunkVerdict[];
  /** Null once cleared. */
  text: string | null;
  /** Each part as [start, end) offsets into `text`; consecutive parts overlap by 1,000 characters. */
  ranges: [number, number][];
} & ScreeningQuote;

export type ScreeningRange = 'today' | '7d' | '30d';
/** `overruled`: the screener flagged, the second opinion passed. */
export type ScreeningFilter = 'all' | 'flagged' | 'overruled' | 'in' | 'out';

export type ScreeningRow = {
  id: string;
  direction: 'in' | 'out';
  createdAt: string;
  verdict: 'pass' | 'flag';
  failed: boolean;
  reason: string;
  toolName: string;
  source: string;
  kind: 'chat' | 'task';
  messageId: string | null;
  taskId: string | null;
  taskTitle: string | null;
  provider: string;
  model: string;
  chunks: number;
  flaggedChunk: number | null;
  chunkVerdicts: ChunkVerdict[];
  inputTokens: number | null;
  outputTokens: number | null;
  cost: number | null;
  durationMs: number | null;
  /** False once a pass's text was cleared after 30 days. */
  hasText: boolean;
  decision: null | { approvalId: string; status: string; reason: string | null; decidedAt: string | null };
} & ScreeningQuote;

export type ScreeningsResponse = {
  range: ScreeningRange;
  filter: ScreeningFilter;
  since: string;
  /** `overruled`: flags the second opinion passed. */
  totals: { count: number; flagged: number; overruled: number; cost: number };
  /** Texts screened in the last 7 days. */
  week: number;
  /** Null when screening is off. */
  onSince: string | null;
  /** Flags waiting for a decision: the tab badge. */
  pendingFlags: number;
  rows: ScreeningRow[];
};

export type Approval = Omit<ApprovalData, 'approvalId' | 'screeningId'> & {
  screening?: ScreeningJson;
  id: string;
  agentId: string;
  agentName: string;
  agentIcon: string | null;
  agentHue: number | null;
  origin: { kind: 'chat'; messageId: string } | { kind: 'task'; taskId: string; taskTitle: string; runId: string };
  createdAt: string;
  decidedAt: string | null;
};

export type MessageStatus = 'done' | 'awaiting_approval' | 'resuming';

export type ModelOption = {
  id: string;
  name: string;
  levels: string[];
  /** Whether the model can run tasks. */
  tasks?: { ok: boolean; reason?: 'no-price' | 'no-mixed-tools' };
  /** USD per million tokens; absent when the model has no price. */
  price?: { input: number; output: number };
};
export type ProviderOption = { id: string; name: string; models: ModelOption[] };

/** A speech-to-text provider whose key is set, from `GET /api/stt-models`. `priced`: has a price per minute. */
export type SttProvider = { id: string; name: string; models: { id: string; name: string; priced: boolean }[] };

export type MemoryAction = 'view' | 'create' | 'str_replace' | 'insert' | 'delete' | 'rename';

/** One thing the agent did (web search, page read, memory, history, connector, computer or browser use, compaction), shown as a row in the answer. */
export type Activity = {
  kind: 'search' | 'read' | 'memory' | 'history' | 'compact' | 'connector' | 'computer' | 'browser';
  /**
   * Connector: what was done ("Read calendar") and to what ("Thu 7 Jan"). Computer: "Ran" and the command.
   * Browser: "Opened" and the site, "Clicked" and the element.
   */
  label?: string;
  detail?: string;
  /** Computer: an image the agent showed, served from `shownUrl`, and its caption. */
  fileId?: string;
  caption?: string;
  /** browser: the row carries an "Open browser" button. */
  openBrowser?: boolean;
  /** Computer: the exit code of a command. */
  exitCode?: number;
  /** The text this call returned went through the screener ("withheld": you rejected it). */
  screened?: 'passed' | 'flagged' | 'withheld';
  /** The outgoing URL, text or command was checked for private data and passed. */
  outgoing?: 'passed';
  query?: string;
  url?: string;
  /** Memory: the file and what was done to it. */
  path?: string;
  action?: MemoryAction;
  /** History: the message that was read in full, with its neighbours. */
  around?: string;
  /** Compaction: what the memory flush saved, or "nothing". */
  saved?: string;
  summaryId?: string;
  state: 'running' | 'done' | 'error';
  error?: string;
};

export type Source = { url: string; title?: string };

export type StoredPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'data-activity'; id: string; data: Activity }
  | { type: 'data-approval'; id: string; data: ApprovalData }
  | { type: 'data-sources'; id: 'sources'; data: { sources: Source[] } };

export type StoredMessage = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning: string | null;
  /** Display parts in order; null on rows saved without them. */
  parts: StoredPart[] | null;
  sources: Source[] | null;
  provider: string | null;
  model: string | null;
  level: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  error: string | null;
  /** Set on messages a task run posted; the title is joined in by the backend. */
  taskId?: string | null;
  taskTitle?: string | null;
  /** A notice from the backend itself, not the model. */
  system?: boolean;
  status?: MessageStatus;
  createdAt: string;
};

export type MessageMeta = {
  provider?: string;
  model?: string;
  level?: string;
  inputTokens?: number;
  outputTokens?: number;
  error?: string;
  taskId?: string;
  taskTitle?: string;
  system?: boolean;
  status?: MessageStatus;
  /** Only on messages loaded from the server, not on ones still only in this browser. */
  createdAt?: string;
};

export type ChatMessage = UIMessage<
  MessageMeta,
  { activity: Activity; approval: ApprovalData; sources: { sources: Source[] } }
>;

export type Schedule = { type: 'cron'; expr: string } | { type: 'once'; at: string };
export type TaskStatus = 'active' | 'paused' | 'done' | 'failed' | 'cancelled';
export type RunStatus = 'running' | 'awaiting_approval' | 'done' | 'failed' | 'stopped' | 'skipped_budget';

export type TaskRun = {
  id: string;
  taskId: string;
  startedAt: string;
  finishedAt: string | null;
  status: RunStatus;
  content: string | null;
  parts: StoredPart[] | null;
  notifications: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cost: number | string | null;
  error: string | null;
};

export type Task = {
  id: string;
  agentId: string;
  title: string;
  instructions: string;
  schedule: Schedule;
  scheduleText: string;
  notes: string | null;
  status: TaskStatus;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRun?: TaskRun | null;
  /** The task read private connector data: its runs start locked down until unlocked (docs/specs/2026-12-23-connectors.md). */
  privateNotes?: boolean;
  /** Set by an unlock: runs aren't shown history from before it. */
  historyFrom?: string | null;
};

/** What the task's next run is shown from earlier runs, besides its notes, newest first. */
export type TaskMemory = {
  earlierRuns: { startedAt: string; content: string }[];
  earlierNotifications: { createdAt: string; content: string }[];
};

export type TaskList = {
  tasks: Task[];
  taskCostToday: number | string;
  chatCostToday: number | string;
  dailyBudgetUsd: number | string;
};

export const RUNS_PAGE = 20;

/** Usage screen (docs/specs/2026-12-23-usage-tracking.md). `unpriced`: some tokens had no price. */
export type UsageCell = { inputTokens: number; outputTokens: number; cost: number; unpriced: boolean };
export type UsageRange = 'today' | '7d' | '30d';
export type UsageRow =
  | ({ kind: 'chat' } & UsageCell)
  | ({ kind: 'task'; taskId: string; title: string; status: TaskStatus } & UsageCell)
  | ({ kind: 'screening' } & UsageCell)
  /** Speech-to-text; tokens are zero, `seconds` is what was transcribed. */
  | ({ kind: 'voice'; seconds: number } & UsageCell);
export type UsageResponse = {
  range: UsageRange;
  /** ISO, the local midnight the range starts at. */
  since: string;
  total: UsageCell;
  agents: { id: string; name: string; provider: string; model: string; icon: string | null; hue: number | null; total: UsageCell; rows: UsageRow[] }[];
};

export type MemoryFile = { path: string; content: string; updatedAt: string };

export type MemoryEvent = {
  id: string;
  path: string;
  action: MemoryAction;
  before: string | null;
  after: string | null;
  source: 'chat' | 'flush' | 'user';
  /** Written in an answer that had received web content. */
  afterWeb: boolean;
  messageId: string | null;
  createdAt: string;
};

export const MEMORY_EVENTS_PAGE = 50;

/** A summary that replaces the messages up to `throughCreatedAt` in what the model sees. */
export type Compaction = {
  id: string;
  throughCreatedAt: string;
  summary: string;
  /** The memory flush's one-line note of what it saved; "nothing", or null when it was skipped. */
  saved: string | null;
  createdAt: string;
  cost: number | string | null;
};

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The backend's own message, when it sent one. */
    readonly detail?: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: init?.body ? { 'content-type': 'application/json' } : undefined,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(body.error ?? `${res.status} ${res.statusText}`, res.status, body.error);
  }
  // 204 and other bodiless successes.
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/**
 * Transcribes one recording with the agent's voice input model (docs/specs/2026-12-25-voice-input-in-chat.md).
 * The raw Blob goes as the body with its own type; `seconds` is the client's timer, used when the
 * provider doesn't report a duration. Throws an ApiError with the server's message.
 */
async function transcribe(agentId: string, blob: Blob, seconds: number): Promise<{ text: string }> {
  const res = await fetch(`/api/agents/${agentId}/transcribe?seconds=${encodeURIComponent(seconds.toFixed(2))}`, {
    method: 'POST',
    headers: { 'content-type': blob.type || 'audio/webm' },
    body: blob,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(body.error ?? `${res.status} ${res.statusText}`, res.status, body.error);
  }
  return (await res.json()) as { text: string };
}

export const api = {
  models: () => request<ProviderOption[]>('/models'),
  sttModels: () => request<SttProvider[]>('/stt-models'),
  transcribe,
  agents: () => request<Agent[]>('/agents'),
  createAgent: (input: AgentInput) => request<Agent>('/agents', { method: 'POST', body: JSON.stringify(input) }),
  updateAgent: (id: string, patch: Partial<AgentInput> | Partial<ScreeningInput>) =>
    request<Agent>(`/agents/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  markSeen: (id: string) => request<void>(`/agents/${id}/seen`, { method: 'POST' }),
  deleteAgent: (id: string) => request<void>(`/agents/${id}`, { method: 'DELETE' }),
  tools: () => request<Tool[]>('/tools'),
  connectors: () => request<ConnectorInfo[]>('/connectors'),
  connections: (agentId: string) => request<Connection[]>(`/agents/${agentId}/connections`),
  connectionResources: (agentId: string, kind: string) =>
    request<ConnectorResource[]>(`/agents/${agentId}/connections/${kind}/resources`),
  /** A part left out keeps the stored one. */
  connect: (
    agentId: string,
    kind: string,
    body: { settings?: Record<string, unknown>; credentials?: Record<string, string> },
  ) =>
    request<{ connection: Connection; resources: ConnectorResource[] }>(`/agents/${agentId}/connections/${kind}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  configureConnection: (agentId: string, kind: string, config: unknown) =>
    request<{ connection: Connection }>(`/agents/${agentId}/connections/${kind}`, {
      method: 'PATCH',
      body: JSON.stringify({ config }),
    }),
  disconnect: (agentId: string, kind: string) =>
    request<void>(`/agents/${agentId}/connections/${kind}`, { method: 'DELETE' }),
  computer: (agentId: string) => request<ComputerState>(`/agents/${agentId}/computer`),
  computerAction: (agentId: string, action: ComputerAction) =>
    request<ComputerState>(`/agents/${agentId}/computer`, { method: 'POST', body: JSON.stringify({ action }) }),
  browser: (agentId: string) => request<BrowserState>(`/agents/${agentId}/browser`),
  browserAction: (agentId: string, action: BrowserAction) =>
    request<BrowserState>(`/agents/${agentId}/browser`, { method: 'POST', body: JSON.stringify({ action }) }),
  browserLease: (agentId: string, body: LeaseRequest) =>
    request<BrowserState>(`/agents/${agentId}/browser/lease`, { method: 'POST', body: JSON.stringify(body) }),
  lockedFiles: (agentId: string) => request<LockedFile[]>(`/agents/${agentId}/computer/locked-files`),
  /** An empty path is /workspace itself. */
  workspaceFiles: (agentId: string, path: string) =>
    request<WorkspaceListing>(`/agents/${agentId}/computer/files${path ? `?path=${encodeURIComponent(path)}` : ''}`),
  workspaceText: (agentId: string, path: string) =>
    request<WorkspaceText>(`/agents/${agentId}/computer/file?path=${encodeURIComponent(path)}&text=1`),
  approvals: (status: 'pending' | 'recent') => request<Approval[]>(`/approvals?status=${status}`),
  decideApproval: (id: string, approved: boolean, reason?: string) =>
    request<{ approval: Approval }>(`/approvals/${id}`, { method: 'POST', body: JSON.stringify({ approved, reason }) }),
  stopAgent: (id: string) => request<void>(`/agents/${id}/stop`, { method: 'POST' }),
  messages: async (id: string): Promise<ChatMessage[]> =>
    (await request<StoredMessage[]>(`/agents/${id}/messages`)).map(toChatMessage),
  tasks: (agentId: string) => request<TaskList>(`/agents/${agentId}/tasks`),
  taskRuns: (taskId: string, offset = 0) => request<TaskRun[]>(`/tasks/${taskId}/runs?offset=${offset}`),
  taskMemory: (taskId: string) => request<TaskMemory>(`/tasks/${taskId}/memory`),
  setTaskStatus: (taskId: string, status: 'active' | 'paused' | 'cancelled') =>
    request<unknown>(`/tasks/${taskId}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  runTask: (taskId: string) => request<unknown>(`/tasks/${taskId}/run`, { method: 'POST' }),
  unlockTask: (taskId: string) => request<unknown>(`/tasks/${taskId}/unlock`, { method: 'POST' }),
  deleteTask: (taskId: string) => request<void>(`/tasks/${taskId}`, { method: 'DELETE' }),
  memory: async (agentId: string) => (await request<{ files: MemoryFile[] }>(`/agents/${agentId}/memory`)).files,
  saveMemory: (agentId: string, path: string, content: string) =>
    request<unknown>(`/agents/${agentId}/memory`, { method: 'PUT', body: JSON.stringify({ path, content }) }),
  deleteMemory: (agentId: string, path: string) =>
    request<void>(`/agents/${agentId}/memory?path=${encodeURIComponent(path)}`, { method: 'DELETE' }),
  memoryEvents: (agentId: string, offset = 0) =>
    request<MemoryEvent[]>(`/agents/${agentId}/memory/events?offset=${offset}`),
  screenings: (agentId: string, range: ScreeningRange, filter: ScreeningFilter) =>
    request<ScreeningsResponse>(`/agents/${agentId}/screenings?range=${range}&filter=${filter}`),
  screening: (agentId: string, screeningId: string) =>
    request<ScreeningJson>(`/agents/${agentId}/screenings/${encodeURIComponent(screeningId)}`),
  usage: (range: UsageRange) => request<UsageResponse>(`/usage?range=${range}`),
  compactions: (agentId: string) => request<Compaction[]>(`/agents/${agentId}/compactions`),
  compact: (agentId: string) => request<{ compaction: Compaction }>(`/agents/${agentId}/compact`, { method: 'POST' }),
  /** Rejects with a 404 when push isn't configured. */
  pushKey: () => request<{ publicKey: string }>('/push/key'),
  pushSubscribe: (subscription: PushSubscriptionJSON) =>
    request<unknown>('/push/subscribe', { method: 'POST', body: JSON.stringify(subscription) }),
  pushUnsubscribe: (endpoint: string) =>
    request<unknown>('/push/subscribe', { method: 'DELETE', body: JSON.stringify({ endpoint }) }),
};

function toChatMessage(m: StoredMessage): ChatMessage {
  return {
    id: m.id,
    role: m.role,
    parts: m.parts ?? partsFromText(m),
    metadata: {
      provider: m.provider ?? undefined,
      model: m.model ?? undefined,
      level: m.level ?? undefined,
      inputTokens: m.inputTokens ?? undefined,
      outputTokens: m.outputTokens ?? undefined,
      error: m.error ?? undefined,
      taskId: m.taskId ?? undefined,
      taskTitle: m.taskTitle ?? undefined,
      system: m.system || undefined,
      status: m.status,
      createdAt: m.createdAt,
    },
  };
}

function partsFromText(m: StoredMessage): ChatMessage['parts'] {
  const parts: ChatMessage['parts'] = [];
  if (m.reasoning) parts.push({ type: 'reasoning', text: m.reasoning });
  if (m.content) parts.push({ type: 'text', text: m.content });
  return parts;
}

/** Display name of a model, falling back to its id. */
export function modelName(providers: ProviderOption[], provider?: string, model?: string): string {
  const p = providers.find((x) => x.id === provider);
  return p?.models.find((m) => m.id === model)?.name ?? model ?? '';
}
