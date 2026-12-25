/**
 * The Usage screen: stored tokens and cost added up per agent, split into chat and each task,
 * over local calendar days (docs/specs/2026-12-23-usage-tracking.md). Read-only over existing
 * rows; cost is taken as stored, never recomputed.
 */
import { and, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import { db } from './db/client.js';
import { agents, compactions, messages, screenings, taskRuns, tasks, transcriptions } from './db/schema.js';
import { startOfLocalDay, startOfLocalDayBefore, timeZone } from './time.js';

export const USAGE_RANGES = ['today', '7d', '30d'] as const;
export type UsageRange = (typeof USAGE_RANGES)[number];
type TaskStatus = (typeof tasks.status.enumValues)[number];

export type UsageCell = { inputTokens: number; outputTokens: number; cost: number; unpriced: boolean };
export type UsageRow =
  | ({ kind: 'chat' } & UsageCell)
  /** The screener's cost for this agent (docs/specs/2026-12-24-screen-untrusted-text-before-the-agent-r.md); only when there was any. */
  | ({ kind: 'screening' } & UsageCell)
  | ({ kind: 'task'; taskId: string; title: string; status: TaskStatus } & UsageCell)
  /** Speech-to-text, priced per minute (docs/specs/2026-12-25-voice-input-in-chat.md); tokens are zero. Only when there was any. */
  | ({ kind: 'voice'; seconds: number } & UsageCell);
export type UsageAgent = {
  id: string;
  name: string;
  provider: string;
  model: string;
  icon: string | null;
  hue: number | null;
  total: UsageCell; rows: UsageRow[] };
export type UsageResponse = { range: UsageRange; since: string; total: UsageCell; agents: UsageAgent[] };

/** The range from a query string: missing means `7d`; anything unknown is null (a 400). */
export function parseRange(value: string | undefined): UsageRange | null {
  if (value === undefined) return '7d';
  return (USAGE_RANGES as readonly string[]).includes(value) ? (value as UsageRange) : null;
}

/** Local midnight the range starts at: today, or 6 / 29 calendar days earlier (all including today). */
export function usageSince(range: UsageRange, now: Date, tz: string = timeZone): Date {
  if (range === 'today') return startOfLocalDay(now, tz);
  return startOfLocalDayBefore(now, range === '7d' ? 6 : 29, tz);
}

const roundMoney = (x: number) => Math.round(x * 1_000_000) / 1_000_000;
const zero = (): UsageCell => ({ inputTokens: 0, outputTokens: 0, cost: 0, unpriced: false });

function add(a: UsageCell, b: UsageCell): UsageCell {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cost: roundMoney(a.cost + b.cost),
    unpriced: a.unpriced || b.unpriced,
  };
}

const hasUsage = (c: UsageCell) => c.inputTokens > 0 || c.outputTokens > 0 || c.cost > 0;

/** The aggregate columns every source shares. pg and PGlite return sums as strings, so Number() them. */
function aggregates(t: { inputTokens: unknown; outputTokens: unknown; cost: unknown }) {
  return {
    inputTokens: sql<string | number | null>`sum(${t.inputTokens})`,
    outputTokens: sql<string | number | null>`sum(${t.outputTokens})`,
    cost: sql<string | number | null>`sum(${t.cost})`,
    unpriced: sql<boolean | null>`bool_or(${t.cost} IS NULL AND (${t.inputTokens} IS NOT NULL OR ${t.outputTokens} IS NOT NULL))`,
  };
}

function cell(r: { inputTokens: unknown; outputTokens: unknown; cost: unknown; unpriced: unknown }): UsageCell {
  return {
    inputTokens: Number(r.inputTokens ?? 0),
    outputTokens: Number(r.outputTokens ?? 0),
    cost: roundMoney(Number(r.cost ?? 0)),
    unpriced: r.unpriced === true || r.unpriced === 't',
  };
}

const ENDED: TaskStatus[] = ['done', 'failed', 'cancelled'];

export async function usageReport(range: UsageRange, now: Date): Promise<UsageResponse> {
  const since = usageSince(range, now);

  const [chatRows, compactionRows, runRows, agentRows, screeningRows, voiceRows] = await Promise.all([
    db
      .select({ agentId: messages.agentId, ...aggregates(messages) })
      .from(messages)
      .where(and(isNull(messages.taskId), gte(messages.createdAt, since)))
      .groupBy(messages.agentId),
    db
      .select({ agentId: compactions.agentId, ...aggregates(compactions) })
      .from(compactions)
      .where(gte(compactions.createdAt, since))
      .groupBy(compactions.agentId),
    db
      .select({ agentId: taskRuns.agentId, taskId: taskRuns.taskId, ...aggregates(taskRuns) })
      .from(taskRuns)
      .where(gte(taskRuns.startedAt, since))
      .groupBy(taskRuns.agentId, taskRuns.taskId),
    db.select({ id: agents.id, name: agents.name, provider: agents.provider, model: agents.model, icon: agents.icon, hue: agents.hue }).from(agents),
    db
      .select({ agentId: screenings.agentId, ...aggregates(screenings) })
      .from(screenings)
      .where(gte(screenings.createdAt, since))
      .groupBy(screenings.agentId),
    db
      .select({
        agentId: transcriptions.agentId,
        seconds: sql<string | number | null>`sum(${transcriptions.seconds})`,
        cost: sql<string | number | null>`sum(${transcriptions.cost})`,
        unpriced: sql<boolean | null>`bool_or(${transcriptions.cost} IS NULL)`,
      })
      .from(transcriptions)
      .where(gte(transcriptions.createdAt, since))
      .groupBy(transcriptions.agentId),
  ]);
  const screening = new Map(screeningRows.map((r) => [r.agentId, cell(r)]));
  const voice = new Map(
    voiceRows.map((r) => [r.agentId, { seconds: Number(r.seconds ?? 0), ...cell({ inputTokens: 0, outputTokens: 0, cost: r.cost, unpriced: r.unpriced }) }]),
  );

  const runTaskIds = runRows.map((r) => r.taskId);
  const live = inArray(tasks.status, ['active', 'paused']);
  const taskRows = await db
    .select({ id: tasks.id, agentId: tasks.agentId, title: tasks.title, status: tasks.status })
    .from(tasks)
    .where(runTaskIds.length ? or(live, inArray(tasks.id, runTaskIds)) : live);

  const chat = new Map<string, UsageCell>();
  for (const r of [...chatRows, ...compactionRows]) chat.set(r.agentId, add(chat.get(r.agentId) ?? zero(), cell(r)));
  const runs = new Map(runRows.map((r) => [r.taskId, cell(r)]));

  const tasksByAgent = new Map<string, UsageRow[]>();
  for (const t of taskRows) {
    const usage = runs.get(t.id) ?? zero();
    if (ENDED.includes(t.status) && !hasUsage(usage)) continue;
    const list = tasksByAgent.get(t.agentId) ?? [];
    list.push({ kind: 'task', taskId: t.id, title: t.title, status: t.status, ...usage });
    tasksByAgent.set(t.agentId, list);
  }

  const result: UsageAgent[] = [];
  let total = zero();
  for (const a of agentRows) {
    const taskList = (tasksByAgent.get(a.id) ?? []) as Extract<UsageRow, { kind: 'task' }>[];
    taskList.sort((x, y) => y.cost - x.cost || x.title.localeCompare(y.title));
    const screened = screening.get(a.id);
    const voiced = voice.get(a.id);
    const rows: UsageRow[] = [
      { kind: 'chat', ...(chat.get(a.id) ?? zero()) },
      ...taskList,
      ...(voiced && voiced.seconds > 0 ? [{ kind: 'voice' as const, ...voiced }] : []),
      ...(screened && hasUsage(screened) ? [{ kind: 'screening' as const, ...screened }] : []),
    ];
    const agentTotal = rows.reduce<UsageCell>((sum, r) => add(sum, r), zero());
    // Seconds alone keep an agent in: an unpriced voice-only agent has no tokens or cost.
    if (!hasUsage(agentTotal) && !(voiced && voiced.seconds > 0)) continue;
    total = add(total, agentTotal);
    result.push({ ...a, total: agentTotal, rows });
  }
  result.sort((x, y) => y.total.cost - x.total.cost || x.name.localeCompare(y.name));

  return { range, since: since.toISOString(), total, agents: result };
}
