import { sql } from 'drizzle-orm';
import { boolean, customType, index, integer, jsonb, numeric, pgTable, primaryKey, real, smallint, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { Source, StoredPart } from '../activity.js';

export type RiskLevel = 'read' | 'write-local' | 'consequential';
export type MessageStatus = 'done' | 'awaiting_approval' | 'resuming';

export const agents = pgTable('agents', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  instructions: text('instructions').notNull().default(''),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  /** 'default' or one of the levels the model supports (see llm.ts). */
  level: text('level').notNull().default('default'),
  /** Search the web and read pages (docs/specs/2026-12-22-web-access.md). */
  webAccess: boolean('web_access').notNull().default(true),
  /**
   * The agent's chosen look: a Lucide icon name (null: the letter) and a tile hue 0–359 (null: hashed
   * from the id). See docs/specs/2026-12-24-choose-an-icon-and-colour-for-each-agent.md.
   */
  icon: text('icon'),
  hue: smallint('hue'),
  /** When the owner last had this chat on screen, by the database clock (docs/specs/2026-12-23-app-icon-badge-on-ios.md). */
  seenAt: timestamp('seen_at', { withTimezone: true }),
  /** Daily cap on task-run cost in USD; chat isn't counted (docs/specs/2026-12-22-scheduled-tasks.md). */
  dailyBudgetUsd: numeric('daily_budget_usd', { precision: 10, scale: 2, mode: 'number' }).notNull().default(10),
  /**
   * Per-tool risk levels raised above the tool's default, e.g. `{ create_task: 'consequential' }`.
   * Stricter only (docs/specs/2026-12-22-tool-risk-and-approvals.md).
   */
  toolRisk: jsonb('tool_risk').$type<Record<string, RiskLevel>>().notNull().default({}),
  /**
   * Screening (docs/specs/2026-12-24-screen-untrusted-text-before-the-agent-r.md): a separate model
   * reads untrusted tool results first. The screener runs at the model's default level. On, the
   * agent has a safe zone (docs/specs/2026-12-24-safe-zone-for-screened-agents.md).
   */
  screening: boolean('screening').notNull().default(false),
  screenerProvider: text('screener_provider'),
  screenerModel: text('screener_model'),
  /** When screening was last turned on (settings: "On since <date>"). */
  screeningSince: timestamp('screening_since', { withTimezone: true }),
  /** Screen outgoing: after private data, URLs, typed text and commands are checked before they run. Only with screening. */
  screenOutgoing: boolean('screen_outgoing').notNull().default(false),
  /**
   * The second opinion on every flag (docs/specs/2026-12-24-fewer-false-flags-from-the-screener.md).
   * All null: Default, resolved at check time by `defaultSecondOpinion()` from the screener.
   */
  secondProvider: text('second_provider'),
  secondModel: text('second_model'),
  secondLevel: text('second_level'),
  /**
   * Voice input (docs/specs/2026-12-25-voice-input-in-chat.md): the speech-to-text model from the
   * `stt` lists in config/models.json. Both null: Off.
   */
  sttProvider: text('stt_provider'),
  sttModel: text('stt_model'),
  /** When the browser-and-screening defaults were applied (once per agent; null retries at the next boot). */
  zoneDefaultsAt: timestamp('zone_defaults_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** One ongoing conversation per agent: messages belong directly to the agent. */
export const messages = pgTable(
  'messages',
  {
    id: text('id').primaryKey(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['user', 'assistant'] }).notNull(),
    content: text('content').notNull(),
    reasoning: text('reasoning'),
    /** For assistant messages: what produced the answer. */
    provider: text('provider'),
    model: text('model'),
    level: text('level'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    /** Display parts of an assistant answer (text, reasoning, activity, sources). Never tool outputs. */
    parts: jsonb('parts').$type<StoredPart[]>(),
    /** Links the answer cited or read; sent to later turns as a `[Sources used: …]` line. */
    sources: jsonb('sources').$type<Source[]>(),
    /** Set when generation failed; content holds whatever was produced. */
    error: text('error'),
    /**
     * Set on messages a task run posted with notify_user, and on backend notices about a task.
     * A message with a role of 'assistant' and no provider is a backend notice.
     */
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    /** USD, from config/models.json prices; null when the model has no price. */
    cost: numeric('cost', { precision: 12, scale: 6, mode: 'number' }),
    /**
     * For a chat answer that completed: the input tokens of its last step, i.e. the size of the
     * prompt the model last saw. Compaction estimates the next prompt from it
     * (docs/specs/2026-12-22-memory-and-compaction.md).
     */
    contextTokens: integer('context_tokens'),
    /**
     * `awaiting_approval` while the answer is paused on a tool approval, `resuming` from the last
     * decision until it has continued (docs/specs/2026-12-22-tool-risk-and-approvals.md).
     */
    status: text('status', { enum: ['done', 'awaiting_approval', 'resuming'] }).notNull().default('done'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('messages_agent_created_idx').on(t.agentId, t.createdAt),
    index('messages_task_idx').on(t.taskId),
    // search_history (historySearch.ts): language-neutral full-text search.
    index('messages_content_fts_idx').using('gin', sql`to_tsvector('simple', ${t.content})`),
  ],
);

export type Schedule = { type: 'cron'; expr: string } | { type: 'once'; at: string };
export type TaskStatus = 'active' | 'paused' | 'done' | 'failed' | 'cancelled';
export type RunStatus = 'running' | 'awaiting_approval' | 'done' | 'failed' | 'stopped' | 'skipped_budget';

/** Scheduled tasks an agent gave itself (docs/specs/2026-12-22-scheduled-tasks.md). */
export const tasks = pgTable(
  'tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    instructions: text('instructions').notNull(),
    schedule: jsonb('schedule').$type<Schedule>().notNull(),
    /** The agent's own plain description of the schedule, shown in the UI. */
    scheduleText: text('schedule_text').notNull(),
    /** The task's memory between runs, at most 2,000 characters. */
    notes: text('notes').notNull().default(''),
    status: text('status', { enum: ['active', 'paused', 'done', 'failed', 'cancelled'] }).notNull().default('active'),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    /** Failed runs in a row (cron), or failed attempts (one-off). */
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    /**
     * The instructions or notes were written by an answer or run that had read private connector
     * data, so a run starts with web tools locked down. Cleared only when the user unlocks the task
     * (docs/specs/2026-12-23-connectors.md).
     */
    privateNotes: boolean('private_notes').notNull().default(false),
    /**
     * Set when the user unlocks the task: later runs see only runs and notifications after it, so
     * history written while it read private data doesn't reach an unlocked run.
     */
    historyFrom: timestamp('history_from', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('tasks_agent_idx').on(t.agentId), index('tasks_due_idx').on(t.status, t.nextRunAt)],
);

export const taskRuns = pgTable(
  'task_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    status: text('status', { enum: ['running', 'awaiting_approval', 'done', 'failed', 'stopped', 'skipped_budget'] }).notNull(),
    content: text('content').notNull().default(''),
    /** Same display parts as messages.parts. Never tool outputs. */
    parts: jsonb('parts').$type<StoredPart[]>(),
    /** notify_user calls so far; updated as they happen, so a restart can see them. */
    notifications: integer('notifications').notNull().default(0),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    cost: numeric('cost', { precision: 12, scale: 6, mode: 'number' }),
    error: text('error'),
  },
  (t) => [index('task_runs_task_started_idx').on(t.taskId, t.startedAt), index('task_runs_agent_started_idx').on(t.agentId, t.startedAt)],
);

/** Web Push subscriptions of the owner's devices. */
export const pushSubscriptions = pgTable('push_subscriptions', {
  endpoint: text('endpoint').primaryKey(),
  keys: jsonb('keys').$type<{ p256dh: string; auth: string }>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Small app-wide values the backend makes for itself, e.g. its Web Push (VAPID) key pair. */
export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * An agent's memory files (docs/specs/2026-12-22-memory-and-compaction.md): `/memories/MEMORY.md`,
 * always in the prompt, and topic files directly under `/memories`.
 */
export const memoryFiles = pgTable(
  'memory_files',
  {
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    /** The full path, e.g. `/memories/MEMORY.md`. */
    path: text('path').notNull(),
    content: text('content').notNull().default(''),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.path] })],
);

export type MemoryAction = 'create' | 'str_replace' | 'insert' | 'delete' | 'rename';
export type MemorySource = 'chat' | 'flush' | 'user';

/** Every change to a memory file, with who made it. */
export const memoryEvents = pgTable(
  'memory_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    /** The file `before` belongs to: for a rename, the old path; for a delete, the deleted file. */
    path: text('path').notNull(),
    /** For a rename: the new path. */
    newPath: text('new_path'),
    action: text('action', { enum: ['create', 'str_replace', 'insert', 'delete', 'rename'] }).notNull(),
    /** Content before the change; null when the file didn't exist. */
    before: text('before'),
    /** Content after the change; null when the file was deleted. */
    after: text('after'),
    /** Written by a screened answer after it read web content (the zone has no write block, so this marks it). */
    afterWeb: boolean('after_web').notNull().default(false),
    /** No `task`: task runs can't write memory. */
    source: text('source', { enum: ['chat', 'flush', 'user'] }).notNull(),
    /** For chat and flush: the answer's id. No foreign key: the answer is saved only when it ends. */
    messageId: text('message_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('memory_events_agent_created_idx').on(t.agentId, t.createdAt)],
);

/** Summaries that replace older turns in what the model sees; the messages themselves stay. */
export const compactions = pgTable(
  'compactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    /** Messages created at or before this time are summarized. */
    throughCreatedAt: timestamp('through_created_at', { withTimezone: true }).notNull(),
    summary: text('summary').notNull(),
    /** The memory flush's one-line note of what it saved; null when the flush was skipped. */
    saved: text('saved'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    /** USD of the memory flush plus the summary; null when the model has no price. */
    cost: numeric('cost', { precision: 12, scale: 6, mode: 'number' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('compactions_agent_created_idx').on(t.agentId, t.createdAt)],
);

/** What a paused answer runs with when it continues: the agent's settings at the time it paused. */
/** Whether a paused answer may resume in the safe zone: it was screened when it paused (old screened snapshots carry `unscreenedSeen`). */
export function pausedScreened(s: Pick<PausedSnapshot, 'screened' | 'unscreenedSeen'>): boolean {
  return s.screened === true || s.unscreenedSeen !== undefined;
}

export type PausedSnapshot = {
  system: string;
  provider: string;
  model: string;
  level: string;
  webAccess: boolean;
  /** The answer had received web content before it paused (the memory tool refuses writes after that). */
  untrustedSeen: boolean;
  /** The answer had received private connector data: web tools stay locked down (docs/specs/2026-12-23-connectors.md). */
  privateSeen?: boolean;
  /** Written by the screening experiment before the safe zone; only its presence is read (the answer was screened). */
  unscreenedSeen?: boolean;
  /**
   * The answer was screened from its start (docs/specs/2026-12-24-safe-zone-for-screened-agents.md):
   * only then does it resume in the safe zone. One that paused unscreened may hold unscreened text.
   */
  screened?: boolean;
  /** Chat: a result of an untrusted or private connector was read; create_task and update_task stay gated. */
  connectorSeen?: boolean;
  /** The connections whose tools the answer had, so a resume defines the same tools. */
  connections?: { kind: string; account: string }[];
  /** The answer had the workspace tools (docs/specs/2026-12-23-agent-computers.md): a resume defines them again, with 50 steps. */
  computer?: boolean;
  /** The answer had the browser tools (docs/specs/2026-12-23-agent-browser.md): a resume defines them again, with 50 steps. */
  browser?: boolean;
  /** Task runs: what the scheduler needs when the run ends. */
  scheduled?: boolean;
  scheduleBefore?: Schedule;
  scheduleChanged?: boolean;
};

/**
 * One answer (chat) or task run paused on tool approvals, with everything needed to continue it
 * (docs/specs/2026-12-22-tool-risk-and-approvals.md). Deleted when the answer ends.
 */
export const pausedAnswers = pgTable(
  'paused_answers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['chat', 'task'] }).notNull(),
    messageId: text('message_id'),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    taskRunId: uuid('task_run_id').references(() => taskRuns.id, { onDelete: 'cascade' }),
    /** The full model prompt (without the system prompt) plus the answer's response messages so far. */
    messages: jsonb('messages').$type<unknown[]>().notNull(),
    /** Display parts so far. */
    parts: jsonb('parts').$type<StoredPart[]>().notNull(),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    /** Input tokens of the answer's first step (chat compaction estimate). */
    contextTokens: integer('context_tokens'),
    cost: numeric('cost', { precision: 12, scale: 6, mode: 'number' }),
    steps: integer('steps').notNull().default(0),
    snapshot: jsonb('snapshot').$type<PausedSnapshot>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('paused_answers_agent_idx').on(t.agentId)],
);

/** `refused`: a connector refused the call before asking (docs/specs/2026-12-23-connectors.md); it never paused. */
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled' | 'executing' | 'done' | 'failed' | 'refused';

/** One gated tool call waiting for, or decided by, the user. Kept after its answer ends. */
export const approvals = pgTable(
  'approvals',
  {
    /** The AI SDK's approvalId. */
    id: text('id').primaryKey(),
    toolCallId: text('tool_call_id').notNull(),
    pausedAnswerId: uuid('paused_answer_id').references(() => pausedAnswers.id, { onDelete: 'set null' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['chat', 'task'] }).notNull(),
    /** Where it came from: the chat answer, or the task and its run. */
    messageId: text('message_id'),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    taskRunId: uuid('task_run_id'),
    toolName: text('tool_name').notNull(),
    input: jsonb('input'),
    summary: text('summary').notNull(),
    /** Facts a connector looked up for the card (docs/specs/2026-12-23-connectors.md). */
    details: jsonb('details').$type<Record<string, string>>(),
    status: text('status', { enum: ['pending', 'approved', 'rejected', 'expired', 'cancelled', 'executing', 'done', 'failed', 'refused'] })
      .notNull()
      .default('pending'),
    reason: text('reason'),
    /** A result the screener flagged: the call already ran, and deciding rewrites its result. */
    screeningId: uuid('screening_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (t) => [
    index('approvals_status_created_idx').on(t.status, t.createdAt),
    index('approvals_paused_idx').on(t.pausedAnswerId),
    index('approvals_tool_call_idx').on(t.toolCallId),
  ],
);

export type ConnectionStatus = 'ok' | 'reconnect' | 'unreachable';

/**
 * One agent's account on a connector (docs/specs/2026-12-23-connectors.md): at most one per agent
 * and connector. `credentials` is encrypted (secrets.ts); the key is never in the database.
 */
export const connections = pgTable(
  'connections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    /** Shown to the user, e.g. the Apple ID. */
    account: text('account').notNull(),
    /** Non-secret settings, e.g. `{ username }` or the mail servers; returned by the API. */
    settings: jsonb('settings').$type<Record<string, unknown>>().notNull().default({}),
    /** `v1:<iv>:<tag>:<ciphertext>`, base64url: one JSON object holding only secrets (the password). */
    credentials: text('credentials').notNull(),
    /** The connector's allowed-resources config, e.g. `{ calendars: [{ id, read, write }] }`. */
    config: jsonb('config').notNull(),
    status: text('status', { enum: ['ok', 'reconnect', 'unreachable'] }).notNull().default('ok'),
    error: text('error'),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('connections_agent_kind_idx').on(t.agentId, t.kind)],
);

export type ComputerStatus = 'creating' | 'running' | 'stopped' | 'error';

/**
 * An agent's computer (docs/specs/2026-12-23-agent-computers.md): its container, network and
 * workspace volume, all named after the agent. At most one per agent.
 */
export const agentComputers = pgTable('agent_computers', {
  agentId: uuid('agent_id')
    .primaryKey()
    .references(() => agents.id, { onDelete: 'cascade' }),
  /** The user turned the computer on: the agent gets the workspace tools. */
  enabled: boolean('enabled').notNull().default(false),
  status: text('status', { enum: ['creating', 'running', 'stopped', 'error'] }).notNull().default('stopped'),
  error: text('error'),
  containerId: text('container_id'),
  /** The agent network's subnet, `10.213.N.0/24`; kept while the row exists. */
  subnet: text('subnet').notNull().unique(),
  /**
   * The execution service's bearer token. Not encrypted: it opens only this container's own
   * execution service, which only the backend can reach.
   */
  token: text('token').notNull(),
  /** Private data was written to the workspace: every list, read and exec counts as reading private data. */
  workspacePrivate: boolean('workspace_private').notNull().default(false),
  workspaceLockedAt: timestamp('workspace_locked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type BrowserStatus = ComputerStatus;

/**
 * An agent's browser (docs/specs/2026-12-23-agent-browser.md): its own container, network and
 * profile volume, apart from the computer. At most one per agent. Its subnet comes from the same
 * pool as the computers' (subnets.ts allocates across both tables).
 */
export const agentBrowsers = pgTable('agent_browsers', {
  agentId: uuid('agent_id')
    .primaryKey()
    .references(() => agents.id, { onDelete: 'cascade' }),
  /** The user turned the browser on: the agent gets the browser tools. */
  enabled: boolean('enabled').notNull().default(false),
  status: text('status', { enum: ['creating', 'running', 'stopped', 'error'] }).notNull().default('stopped'),
  error: text('error'),
  containerId: text('container_id'),
  /** The browser network's subnet, `10.213.N.0/24`; kept while the row exists. */
  subnet: text('subnet').notNull().unique(),
  /** browserd's bearer token. Not encrypted: only the backend can reach browserd. */
  token: text('token').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Postgres `bytea`; node-postgres returns a Buffer, PGlite a Uint8Array. */
const bytea = customType<{ data: Buffer; driverData: Buffer | Uint8Array }>({
  dataType: () => 'bytea',
  fromDriver: (v) => (Buffer.isBuffer(v) ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength)),
});

/**
 * An image the agent showed in chat with `workspace_show` (docs/specs/2026-12-23-workspace-files.md):
 * a copy of the file's bytes when it was shown, so it outlives a Reset or a deleted workspace.
 * Served only by `GET /api/agents/:id/shown/:fileId`. No total limit; deleting the agent deletes them.
 */
export const shownFiles = pgTable(
  'shown_files',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    /** The path as shown, absolute under /workspace. */
    path: text('path').notNull(),
    /** From the extension's allowlist entry, checked against the header. */
    mime: text('mime').notNull(),
    size: integer('size').notNull(),
    /** Null for SVG. */
    width: integer('width'),
    height: integer('height'),
    caption: text('caption'),
    bytes: bytea('bytes').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('shown_files_agent_idx').on(t.agentId)],
);

export type ScreeningVerdict = 'pass' | 'flag';
/** One check's verdict on one chunk. `quoteAt`/`quoteLength`: the matched span in the whole screened text, absent when the quote wasn't found. */
export type CheckVerdict = { verdict: ScreeningVerdict; reason: string; failed?: boolean; quote?: string; quoteAt?: number; quoteLength?: number };
/** The screener's verdict on one chunk, with the second opinion's when the chunk was flagged (docs/specs/2026-12-24-fewer-false-flags-from-the-screener.md). */
export type ChunkVerdict = CheckVerdict & { second?: CheckVerdict };

/**
 * One untrusted tool result the screener read (docs/specs/2026-12-24-screen-untrusted-text-before-the-agent-r.md):
 * the verdict log and the screener's cost record. `output` is what the tool returned; it's kept on
 * flags (the resume needs it) and cleared on passes after 30 days.
 */
export const screenings = pgTable(
  'screenings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['chat', 'task'] }).notNull(),
    messageId: text('message_id'),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    taskRunId: uuid('task_run_id'),
    toolCallId: text('tool_call_id').notNull(),
    toolName: text('tool_name').notNull(),
    /** The call's summarize() line. */
    source: text('source').notNull(),
    verdict: text('verdict', { enum: ['pass', 'flag'] }).notNull(),
    /** `in`: a tool result read before the agent; `out`: a URL, text or command checked before it left (`output` holds it). */
    direction: text('direction', { enum: ['in', 'out'] }).notNull().default('in'),
    reason: text('reason').notNull().default(''),
    /** The flag came from a failure (timeout, provider error, missing key, unparseable answer). */
    failed: boolean('failed').notNull().default(false),
    chunks: integer('chunks').notNull().default(1),
    /** 1-based; null on a pass. */
    flaggedChunk: integer('flagged_chunk'),
    chunkVerdicts: jsonb('chunk_verdicts').$type<ChunkVerdict[]>().notNull().default([]),
    output: jsonb('output'),
    /** Alfred's own notes from the result (notes.ts): not screened, merged back on approval. */
    notes: jsonb('notes'),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    cost: numeric('cost', { precision: 12, scale: 6, mode: 'number' }),
    durationMs: integer('duration_ms'),
    /**
     * The first screener's quote for the reported chunk and where it matched in the screened text
     * (docs/specs/2026-12-24-fewer-false-flags-from-the-screener.md). `quoteFound` null: no quote
     * (a pass, a failure flag, or a row from before quotes).
     */
    quote: text('quote'),
    quoteFound: boolean('quote_found'),
    quoteAt: integer('quote_at'),
    quoteLen: integer('quote_len'),
    /**
     * The second opinion, run on flags only; all null when there was none. The top-level verdict,
     * reason and failed are the final result; provider and model stay the first screener's, and
     * `cost` is the sum of both checks (`secondCost` is the second's share).
     */
    secondProvider: text('second_provider'),
    secondModel: text('second_model'),
    secondLevel: text('second_level'),
    secondVerdict: text('second_verdict', { enum: ['pass', 'flag'] }),
    secondReason: text('second_reason'),
    secondQuote: text('second_quote'),
    secondQuoteAt: integer('second_quote_at'),
    secondQuoteLen: integer('second_quote_len'),
    secondFailed: boolean('second_failed'),
    secondCost: numeric('second_cost', { precision: 12, scale: 6, mode: 'number' }),
    secondInputTokens: integer('second_input_tokens'),
    secondOutputTokens: integer('second_output_tokens'),
    secondDurationMs: integer('second_duration_ms'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('screenings_agent_created_idx').on(t.agentId, t.createdAt), index('screenings_tool_call_idx').on(t.toolCallId)],
);

/**
 * One speech-to-text call that returned a transcript, blank included: the Voice cost record
 * (docs/specs/2026-12-25-voice-input-in-chat.md). The audio itself is never stored.
 */
export const transcriptions = pgTable(
  'transcriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    seconds: real('seconds').notNull(),
    /** USD; null when the model has no price in config/models.json. */
    cost: numeric('cost', { precision: 12, scale: 6, mode: 'number' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('transcriptions_agent_created_idx').on(t.agentId, t.createdAt)],
);

export type Screening = typeof screenings.$inferSelect;
export type Agent = typeof agents.$inferSelect;
export type AgentComputer = typeof agentComputers.$inferSelect;
export type AgentBrowser = typeof agentBrowsers.$inferSelect;
export type Connection = typeof connections.$inferSelect;
export type PausedAnswer = typeof pausedAnswers.$inferSelect;
export type Approval = typeof approvals.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type Task = typeof tasks.$inferSelect;
export type TaskRun = typeof taskRuns.$inferSelect;
export type MemoryFile = typeof memoryFiles.$inferSelect;
export type MemoryEvent = typeof memoryEvents.$inferSelect;
export type Compaction = typeof compactions.$inferSelect;
