/**
 * The Screening view's data (docs/specs/2026-12-24-screen-untrusted-text-before-the-agent-r.md):
 * every verdict of one agent over a range, with totals, and a flag's decision read from its
 * approval row. The screened text itself is loaded per verdict (`screeningDetail`).
 */
import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { type ScreeningJson, screeningJson, type ScreeningQuoteJson, screeningQuoteJson } from './approvals.js';
import { db } from './db/client.js';
import { type ApprovalStatus, approvals, type ChunkVerdict, screenings, tasks } from './db/schema.js';
import { startOfLocalDayBefore } from './time.js';
import { type UsageRange, usageSince } from './usage.js';

/**
 * `in`: tool results read before the agent; `out`: outgoing checks (docs/specs/2026-12-24-safe-zone-for-screened-agents.md).
 * `overruled`: flags the second opinion passed (docs/specs/2026-12-24-fewer-false-flags-from-the-screener.md).
 */
export const SCREENING_FILTERS = ['all', 'flagged', 'overruled', 'in', 'out'] as const;
export type ScreeningFilter = (typeof SCREENING_FILTERS)[number];

/** At most this many verdicts are listed; totals count them all. */
export const SCREENINGS_LIMIT = 500;

export type ScreeningDecision = {
  approvalId: string;
  /** `pending` waits for the user; `approved` / `done` were approved; `rejected`, `expired`, `cancelled` never reached the agent. */
  status: ApprovalStatus;
  reason: string | null;
  decidedAt: string | null;
};

export type ScreeningRow = {
  id: string;
  createdAt: string;
  verdict: 'pass' | 'flag';
  /** `out`: an outgoing check; its `source` is the call and its text the checked value. */
  direction: 'in' | 'out';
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
  /** A flag's approval; null on a pass, or a flag whose answer failed before it could pause. */
  decision: ScreeningDecision | null;
} & ScreeningQuoteJson;

export type ScreeningsResponse = {
  range: UsageRange;
  filter: ScreeningFilter;
  since: string;
  /** `overruled`: flags the second opinion passed. */
  totals: { count: number; flagged: number; overruled: number; cost: number };
  /** Texts screened in the last 7 days, for the settings line. */
  week: number;
  /** When screening was last turned on; null when it's off. */
  onSince: string | null;
  /** Flags waiting for the user, for the tab's badge. */
  pendingFlags: number;
  rows: ScreeningRow[];
};

export function parseFilter(value: string | undefined): ScreeningFilter | null {
  if (value === undefined) return 'all';
  return (SCREENING_FILTERS as readonly string[]).includes(value) ? (value as ScreeningFilter) : null;
}

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

export async function listScreenings(
  agent: { id: string; screening: boolean; screeningSince: Date | null },
  range: UsageRange,
  filter: ScreeningFilter,
  now = new Date(),
): Promise<ScreeningsResponse> {
  const since = usageSince(range, now);
  const inRange = and(eq(screenings.agentId, agent.id), gte(screenings.createdAt, since));
  const [totals] = await db
    .select({
      count: sql<number>`count(*)::int`,
      flagged: sql<number>`count(*) filter (where ${screenings.verdict} = 'flag')::int`,
      overruled: sql<number>`count(*) filter (where ${screenings.secondVerdict} = 'pass')::int`,
      cost: sql<string | number | null>`sum(${screenings.cost})`,
    })
    .from(screenings)
    .where(inRange);
  const [week] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(screenings)
    .where(and(eq(screenings.agentId, agent.id), gte(screenings.createdAt, startOfLocalDayBefore(now, 6))));
  const [pending] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(approvals)
    .where(and(eq(approvals.agentId, agent.id), eq(approvals.status, 'pending'), sql`${approvals.screeningId} is not null`));
  const rows = await db
    .select({
      s: {
        id: screenings.id,
        createdAt: screenings.createdAt,
        verdict: screenings.verdict,
        direction: screenings.direction,
        failed: screenings.failed,
        reason: screenings.reason,
        toolName: screenings.toolName,
        source: screenings.source,
        kind: screenings.kind,
        messageId: screenings.messageId,
        taskId: screenings.taskId,
        provider: screenings.provider,
        model: screenings.model,
        chunks: screenings.chunks,
        flaggedChunk: screenings.flaggedChunk,
        chunkVerdicts: screenings.chunkVerdicts,
        inputTokens: screenings.inputTokens,
        outputTokens: screenings.outputTokens,
        cost: screenings.cost,
        durationMs: screenings.durationMs,
        hasText: sql<boolean>`${screenings.output} is not null`,
      },
      q: {
        quote: screenings.quote,
        quoteFound: screenings.quoteFound,
        quoteAt: screenings.quoteAt,
        quoteLen: screenings.quoteLen,
        secondProvider: screenings.secondProvider,
        secondModel: screenings.secondModel,
        secondLevel: screenings.secondLevel,
        secondVerdict: screenings.secondVerdict,
        secondReason: screenings.secondReason,
        secondQuote: screenings.secondQuote,
        secondQuoteAt: screenings.secondQuoteAt,
        secondQuoteLen: screenings.secondQuoteLen,
        secondFailed: screenings.secondFailed,
        secondCost: screenings.secondCost,
      },
      taskTitle: tasks.title,
      a: { id: approvals.id, status: approvals.status, reason: approvals.reason, decidedAt: approvals.decidedAt },
    })
    .from(screenings)
    .leftJoin(tasks, eq(screenings.taskId, tasks.id))
    .leftJoin(approvals, eq(approvals.screeningId, screenings.id))
    .where(
      filter === 'flagged'
        ? and(inRange, eq(screenings.verdict, 'flag'))
        : filter === 'overruled'
          ? and(inRange, eq(screenings.secondVerdict, 'pass'))
          : filter === 'in' || filter === 'out'
            ? and(inRange, eq(screenings.direction, filter))
            : inRange,
    )
    .orderBy(desc(screenings.createdAt))
    .limit(SCREENINGS_LIMIT);
  return {
    range,
    filter,
    since: since.toISOString(),
    totals: {
      count: Number(totals?.count ?? 0),
      flagged: Number(totals?.flagged ?? 0),
      overruled: Number(totals?.overruled ?? 0),
      cost: Math.round(Number(totals?.cost ?? 0) * 1_000_000) / 1_000_000,
    },
    week: Number(week?.n ?? 0),
    onSince: agent.screening ? iso(agent.screeningSince) : null,
    pendingFlags: Number(pending?.n ?? 0),
    rows: rows.map(({ s, q, taskTitle, a }) => ({
      ...s,
      ...screeningQuoteJson(q),
      createdAt: iso(s.createdAt)!,
      hasText: s.hasText === true || (s.hasText as unknown) === 't',
      taskTitle: taskTitle ?? null,
      decision: a?.id ? { approvalId: a.id, status: a.status!, reason: a.reason ?? null, decidedAt: iso(a.decidedAt) } : null,
    })),
  };
}

/** One verdict with its screened text, or undefined when it isn't this agent's. */
export async function screeningDetail(agentId: string, id: string): Promise<ScreeningJson | undefined> {
  const [row] = await db
    .select()
    .from(screenings)
    .where(and(eq(screenings.agentId, agentId), eq(screenings.id, id)));
  return row ? screeningJson(row) : undefined;
}
