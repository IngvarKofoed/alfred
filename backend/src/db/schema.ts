import { boolean, index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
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
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('messages_agent_created_idx').on(t.agentId, t.createdAt)],
);

export type Agent = typeof agents.$inferSelect;
export type Message = typeof messages.$inferSelect;
