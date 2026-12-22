import { sql } from 'drizzle-orm';
import { boolean, index, integer, jsonb, numeric, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { Source, StoredPart } from '../activity.js';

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
  /** Daily cap on task-run cost in USD; chat isn't counted (docs/specs/2026-12-22-scheduled-tasks.md). */
  dailyBudgetUsd: numeric('daily_budget_usd', { precision: 10, scale: 2, mode: 'number' }).notNull().default(10),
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
export type RunStatus = 'running' | 'done' | 'failed' | 'stopped' | 'skipped_budget';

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
    status: text('status', { enum: ['running', 'done', 'failed', 'stopped', 'skipped_budget'] }).notNull(),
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

export type Agent = typeof agents.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type Task = typeof tasks.$inferSelect;
export type TaskRun = typeof taskRuns.$inferSelect;
export type MemoryFile = typeof memoryFiles.$inferSelect;
export type MemoryEvent = typeof memoryEvents.$inferSelect;
export type Compaction = typeof compactions.$inferSelect;
