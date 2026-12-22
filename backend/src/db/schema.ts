import { index, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const agents = pgTable('agents', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  instructions: text('instructions').notNull().default(''),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  /** 'default' or one of the levels the model supports (see llm.ts). */
  level: text('level').notNull().default('default'),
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
    /** Set when generation failed; content holds whatever was produced. */
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('messages_agent_created_idx').on(t.agentId, t.createdAt)],
);

export type Agent = typeof agents.$inferSelect;
export type Message = typeof messages.$inferSelect;
