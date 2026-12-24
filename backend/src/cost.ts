/**
 * What model calls cost, from the prices in config/models.json, and today's spend per agent
 * (docs/specs/2026-12-22-scheduled-tasks.md). Only task runs count towards the daily cap.
 */
import { and, eq, gte, isNull, sql } from 'drizzle-orm';
import { db } from './db/client.js';
import { compactions, messages, screenings, taskRuns } from './db/schema.js';
import { type Price, priceFor } from './llm.js';
import { startOfLocalDay } from './time.js';

export type Usage = { inputTokens?: number; outputTokens?: number };

/** Cost in USD of the given usage at a price (per million tokens). */
export function computeCost(price: Price, usage: Usage): number {
  const cost = ((usage.inputTokens ?? 0) * price.input + (usage.outputTokens ?? 0) * price.output) / 1_000_000;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

/** Cost in USD, or null when the model has no price (it then counts as $0). */
export function costOf(provider: string, model: string, usage: Usage): number | null {
  const price = priceFor(provider, model);
  return price ? computeCost(price, usage) : null;
}

/** Sum of today's task-run costs for the agent (with their screening), since local midnight. This is what the cap checks. */
export async function taskCostToday(agentId: string, now = new Date()): Promise<number> {
  const [row] = await db
    .select({ total: sql<string | null>`sum(${taskRuns.cost})` })
    .from(taskRuns)
    .where(and(eq(taskRuns.agentId, agentId), gte(taskRuns.startedAt, startOfLocalDay(now))));
  // Screening a task run counts against the cap too (docs/specs/2026-12-24-screen-untrusted-text-before-the-agent-r.md).
  const [screened] = await db
    .select({ total: sql<string | null>`sum(${screenings.cost})` })
    .from(screenings)
    .where(and(eq(screenings.agentId, agentId), eq(screenings.kind, 'task'), gte(screenings.createdAt, startOfLocalDay(now))));
  return Number(row?.total ?? 0) + Number(screened?.total ?? 0);
}

/**
 * Sum of today's chat costs, for display only: answers plus compactions (memory flush and
 * summary). Notifications carry no cost (it's on the run).
 */
export async function chatCostToday(agentId: string, now = new Date()): Promise<number> {
  const midnight = startOfLocalDay(now);
  const [row] = await db
    .select({ total: sql<string | null>`sum(${messages.cost})` })
    .from(messages)
    .where(and(eq(messages.agentId, agentId), isNull(messages.taskId), gte(messages.createdAt, midnight)));
  const [comp] = await db
    .select({ total: sql<string | null>`sum(${compactions.cost})` })
    .from(compactions)
    .where(and(eq(compactions.agentId, agentId), gte(compactions.createdAt, midnight)));
  return Number(row?.total ?? 0) + Number(comp?.total ?? 0);
}
