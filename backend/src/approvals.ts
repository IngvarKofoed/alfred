/**
 * The approval gate's durable state (docs/specs/2026-12-22-tool-risk-and-approvals.md): saving a
 * paused answer and its approvals, deciding, expiring and cancelling them, continuing a paused
 * answer through the AI SDK's own approval protocol, and what a restart does. The chat and the
 * scheduler register how they continue their own kind of answer (`setResumer`).
 */
import type { ModelMessage, ToolSet } from 'ai';
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, type SQL, sql } from 'drizzle-orm';
import type { ApprovalPart, LivePart, StoredPart } from './activity.js';
import { db } from './db/client.js';
import {
  type Agent,
  agents,
  type Approval,
  approvals,
  type ApprovalStatus,
  messages,
  type PausedAnswer,
  pausedAnswers,
  type PausedSnapshot,
  type CheckVerdict,
  type ChunkVerdict,
  type Screening,
  screenings,
  taskRuns,
  tasks,
} from './db/schema.js';
import { ModelSelectionError, resolveModel } from './llm.js';
import { sendPush } from './notify.js';
import { summarize } from './risk.js';
import type { Describer } from './connectors/connections.js';
import { type PendingApproval, type RefusedCall, type RunningAnswer, runAnswer } from './runner.js';
import { chunkRanges, findQuote, type ScreenContext, screenedText, WITHHELD_TEXT } from './screener.js';

/** Pending approvals older than this expire, as rejected. */
export const APPROVAL_TTL_MS = 24 * 60 * 60_000;
export const EXPIRED_REASON = 'no answer within 24 hours';
export const NEW_MESSAGE_REASON = 'the user sent a new message';
export const INTERRUPTED_RESUME = 'Interrupted by a restart while continuing';
export const INTERRUPTED_CALL = 'interrupted; it may or may not have happened';

type Log = (err: unknown, msg: string) => void;
type Kind = 'chat' | 'task';

const sumOrNull = (a: number | null | undefined, b: number | null | undefined) =>
  a == null && b == null ? null : (a ?? 0) + (b ?? 0);
export const addCost = (a: number | null | undefined, b: number | null | undefined) => {
  const s = sumOrNull(a, b);
  return s === null ? null : Math.round(s * 1_000_000) / 1_000_000;
};
export const addTokens = (a: number | null | undefined, b: number | null | undefined) => sumOrNull(a, b);

// ---------------------------------------------------------------------------
// Resumers

const resumers: Partial<Record<Kind, (paused: PausedAnswer) => Promise<void>>> = {};

/** How answers of a kind continue once all their approvals are decided. */
export function setResumer(kind: Kind, fn: (paused: PausedAnswer) => Promise<void>): void {
  resumers[kind] = fn;
}

let resumeLog: Log = (err, msg) => console.error(msg, err);
export function setApprovalLog(log: Log): void {
  resumeLog = log;
}

/** Resumes started in the background, so tests (and shutdown) can wait for them. */
const inFlight = new Set<Promise<void>>();
export async function settleResumes(): Promise<void> {
  while (inFlight.size) await Promise.allSettled([...inFlight]);
}

function startResume(paused: PausedAnswer): void {
  const fn = resumers[paused.kind];
  if (!fn) return;
  const p = fn(paused)
    .catch((err) => resumeLog(err, 'continuing an answer failed'))
    .finally(() => inFlight.delete(p));
  inFlight.add(p);
}

// ---------------------------------------------------------------------------
// Display parts

/** Sets the status (and reason) of approval parts from the approvals table. */
export async function refreshApprovalParts<T extends StoredPart[] | null>(parts: T): Promise<T> {
  if (!parts) return parts;
  const ids = parts.filter((p): p is ApprovalPart => p.type === 'data-approval').map((p) => p.id);
  if (!ids.length) return parts;
  const rows = await db.select().from(approvals).where(inArray(approvals.id, ids));
  return applyStatuses(parts, rows) as T;
}

function applyStatuses(parts: StoredPart[], rows: Pick<Approval, 'id' | 'status' | 'reason'>[]): StoredPart[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  return parts.map((p) => {
    if (p.type !== 'data-approval') return p;
    const r = byId.get(p.id);
    return r ? { ...p, data: { ...p.data, status: r.status, reason: r.reason } } : p;
  });
}

/** Writes the approvals' current status into the message or task run that shows them. */
async function syncParts(rows: Approval[]): Promise<void> {
  const chat = new Set(rows.filter((r) => r.kind === 'chat' && r.messageId).map((r) => r.messageId!));
  const runs = new Set(rows.filter((r) => r.kind === 'task' && r.taskRunId).map((r) => r.taskRunId!));
  for (const id of chat) {
    const [m] = await db.select({ parts: messages.parts }).from(messages).where(eq(messages.id, id));
    if (m?.parts) await db.update(messages).set({ parts: await refreshApprovalParts(m.parts) }).where(eq(messages.id, id));
  }
  for (const id of runs) {
    const [r] = await db.select({ parts: taskRuns.parts }).from(taskRuns).where(eq(taskRuns.id, id));
    if (r?.parts) await db.update(taskRuns).set({ parts: await refreshApprovalParts(r.parts) }).where(eq(taskRuns.id, id));
  }
}

async function setStatus(
  where: SQL | undefined,
  status: ApprovalStatus,
  reason: string | null | undefined,
  now: Date,
): Promise<Approval[]> {
  const rows = await db
    .update(approvals)
    .set({ status, ...(reason !== undefined ? { reason } : {}), decidedAt: sql`coalesce(${approvals.decidedAt}, ${now.toISOString()}::timestamptz)` })
    .where(where)
    .returning();
  await syncParts(rows);
  return rows;
}

// ---------------------------------------------------------------------------
// Pausing

export type PauseInput = {
  agent: Pick<Agent, 'id' | 'name'>;
  kind: Kind;
  messageId?: string;
  taskId?: string;
  taskRunId?: string;
  /** The prompt the answer ran with plus its response messages. */
  messages: ModelMessage[];
  parts: StoredPart[];
  inputTokens: number | null;
  outputTokens: number | null;
  contextTokens: number | null;
  cost: number | null;
  steps: number;
  snapshot: PausedSnapshot;
  pending: PendingApproval[];
  /** When an answer pauses again: its paused_answers row, which is replaced. */
  replaceId?: string;
  log?: Log;
};

/** Saves the paused answer and one approval per request, and sends one push. */
export async function savePause(input: PauseInput): Promise<PausedAnswer> {
  const values = {
    agentId: input.agent.id,
    kind: input.kind,
    messageId: input.messageId ?? null,
    taskId: input.taskId ?? null,
    taskRunId: input.taskRunId ?? null,
    messages: input.messages as unknown[],
    parts: input.parts,
    inputTokens: input.inputTokens,
    outputTokens: input.outputTokens,
    contextTokens: input.contextTokens,
    cost: input.cost,
    steps: input.steps,
    snapshot: input.snapshot,
  };
  const paused = await db.transaction(async (tx) => {
    let row: PausedAnswer | undefined;
    if (input.replaceId) {
      [row] = await tx.update(pausedAnswers).set(values).where(eq(pausedAnswers.id, input.replaceId)).returning();
    }
    if (!row) [row] = await tx.insert(pausedAnswers).values({ ...(input.replaceId ? { id: input.replaceId } : {}), ...values }).returning();
    if (input.kind === 'task' && input.taskRunId) {
      // In the same transaction, so a crash (or a failed save) can't leave the run `running`
      // with pending approvals that, once decided, would never continue it.
      await tx
        .update(taskRuns)
        .set({ status: 'awaiting_approval' })
        .where(and(eq(taskRuns.id, input.taskRunId), eq(taskRuns.status, 'running')));
    }
    await tx.insert(approvals).values(
      input.pending.map((p) => ({
        id: p.approvalId,
        toolCallId: p.toolCallId,
        pausedAnswerId: row!.id,
        agentId: input.agent.id,
        kind: input.kind,
        messageId: input.messageId ?? null,
        taskId: input.taskId ?? null,
        taskRunId: input.taskRunId ?? null,
        toolName: p.toolName,
        input: (p.input ?? null) as never,
        summary: p.summary ?? summarize(p.toolName, p.input),
        details: p.details ?? null,
        screeningId: p.screeningId ?? null,
      })),
    );
    return row!;
  });
  const first = input.pending[0]!.summary ?? summarize(input.pending[0]!.toolName, input.pending[0]!.input);
  const more = input.pending.length > 1 ? ` (+${input.pending.length - 1} more)` : '';
  void sendPush({ title: 'Approval needed', body: `${input.agent.name}: ${first}${more}`.slice(0, 200), url: '/#/approvals' }).catch((err) =>
    input.log?.(err, 'push failed'),
  );
  return paused;
}

/**
 * Stores the calls a connector refused before asking (docs/specs/2026-12-23-connectors.md), as
 * `refused` approvals for the inbox history. They never paused, so there is no push.
 */
export async function saveRefused(
  where: { agentId: string; kind: Kind; messageId?: string; taskId?: string; taskRunId?: string },
  refused: RefusedCall[],
  now = new Date(),
): Promise<void> {
  if (!refused.length) return;
  await db
    .insert(approvals)
    .values(
      refused.map((r) => ({
        id: r.approvalId,
        toolCallId: r.toolCallId,
        pausedAnswerId: null,
        agentId: where.agentId,
        kind: where.kind,
        messageId: where.messageId ?? null,
        taskId: where.taskId ?? null,
        taskRunId: where.taskRunId ?? null,
        toolName: r.toolName,
        input: (r.input ?? null) as never,
        summary: summarize(r.toolName, r.input),
        status: 'refused' as const,
        reason: r.reason,
        decidedAt: now,
      })),
    )
    .onConflictDoNothing();
}

// ---------------------------------------------------------------------------
// Deciding

export type DecideResult = { ok: true; approval: Approval } | { ok: false; code: 404 | 409; error: string };

const pendingCount = async (pausedAnswerId: string) => {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(approvals)
    .where(and(eq(approvals.pausedAnswerId, pausedAnswerId), eq(approvals.status, 'pending')));
  return Number(r?.n ?? 0);
};

/** After a decision: when the answer has no pending approvals left, it continues. */
async function afterDecision(pausedAnswerId: string | null): Promise<void> {
  if (!pausedAnswerId) return;
  if ((await pendingCount(pausedAnswerId)) > 0) return;
  const [paused] = await db.select().from(pausedAnswers).where(eq(pausedAnswers.id, pausedAnswerId));
  if (!paused) return;
  if (paused.kind === 'chat' && paused.messageId) {
    // From now on a new chat message gets 409 until the answer has continued. Only from
    // `awaiting_approval`: a new message may have just cancelled the answer and set it `done`.
    await db
      .update(messages)
      .set({ status: 'resuming' })
      .where(and(eq(messages.id, paused.messageId), eq(messages.status, 'awaiting_approval')));
  }
  startResume(paused);
}

/** Approves or rejects a pending approval; the answer continues once all of its approvals are decided. */
export async function decide(id: string, approved: boolean, reason?: string | null, now = new Date()): Promise<DecideResult> {
  const why = reason?.trim() ? reason.trim().slice(0, 2_000) : null;
  const [row] = await setStatus(and(eq(approvals.id, id), eq(approvals.status, 'pending')), approved ? 'approved' : 'rejected', why, now);
  if (!row) {
    const [existing] = await db.select().from(approvals).where(eq(approvals.id, id));
    if (!existing) return { ok: false, code: 404, error: 'Approval not found' };
    return { ok: false, code: 409, error: `This approval was already ${existing.status === 'pending' ? 'decided' : existing.status}.` };
  }
  await afterDecision(row.pausedAnswerId);
  return { ok: true, approval: row };
}

/** Expires pending approvals older than 24 hours, as rejected; their answers continue. */
export async function expireApprovals(now = new Date()): Promise<number> {
  const rows = await setStatus(
    and(eq(approvals.status, 'pending'), lt(approvals.createdAt, new Date(now.getTime() - APPROVAL_TTL_MS))),
    'expired',
    EXPIRED_REASON,
    now,
  );
  for (const id of new Set(rows.map((r) => r.pausedAnswerId))) await afterDecision(id);
  return rows.length;
}

// ---------------------------------------------------------------------------
// Cancelling and closing

export function cancelNote(toolName: string): string {
  return `[The tool call ${toolName} was cancelled while waiting for approval and did not run.]`;
}

/** A cancelled screening approval: the call ran, but its result never reached the agent. */
export function screeningCancelNote(toolName: string): string {
  return `[The result of ${toolName} was held back by the screener and never reached the agent.]`;
}

/**
 * Closes a paused answer as it stands: its approvals that haven't run (pending or approved)
 * become cancelled, and the row is deleted. Returns the cancelled approvals. The chat message
 * gets a note per cancelled call; a task run is closed by the scheduler.
 */
export async function cancelPaused(paused: Pick<PausedAnswer, 'id' | 'kind' | 'messageId'>, reason: string, now = new Date()): Promise<Approval[]> {
  const cancelled = await setStatus(
    and(eq(approvals.pausedAnswerId, paused.id), inArray(approvals.status, ['pending', 'approved'])),
    'cancelled',
    reason,
    now,
  );
  await db.delete(pausedAnswers).where(eq(pausedAnswers.id, paused.id));
  if (paused.kind === 'chat' && paused.messageId) {
    const [m] = await db.select().from(messages).where(eq(messages.id, paused.messageId));
    if (m) {
      const notes = cancelled.map((a) => (a.screeningId ? screeningCancelNote(a.toolName) : cancelNote(a.toolName))).join('\n');
      await db
        .update(messages)
        .set({
          status: 'done',
          content: notes ? (m.content ? `${m.content}\n\n${notes}` : notes) : m.content,
          parts: await refreshApprovalParts(m.parts),
        })
        .where(eq(messages.id, m.id));
    }
  }
  return cancelled;
}

/** Cancels the agent's paused chat answers, e.g. because the user sent a new message. */
export async function cancelChatPaused(agentId: string, reason = NEW_MESSAGE_REASON): Promise<number> {
  const rows = await db.select().from(pausedAnswers).where(and(eq(pausedAnswers.agentId, agentId), eq(pausedAnswers.kind, 'chat')));
  let n = 0;
  for (const p of rows) n += (await cancelPaused(p, reason)).length;
  return n;
}

export const SETTINGS_CHANGED_REASON = 'connection settings changed';

/**
 * Cancels every answer or task run of the agent that waits on a pending approval of one of these
 * tools, e.g. a connector's tools after its connection's settings changed, so an approval can't
 * send something other than its card showed. Chat answers close like a new-message cancel; task
 * runs go through `stopTaskRun`, which closes them as stopped. Returns how many were closed.
 */
export async function cancelPendingForTools(
  agentId: string,
  toolNames: string[],
  reason: string,
  stopTaskRun: (paused: PausedAnswer, reason: string) => Promise<void>,
): Promise<number> {
  if (!toolNames.length) return 0;
  const rows = await db
    .selectDistinct({ p: pausedAnswers })
    .from(pausedAnswers)
    .innerJoin(approvals, eq(approvals.pausedAnswerId, pausedAnswers.id))
    .where(and(eq(pausedAnswers.agentId, agentId), eq(approvals.status, 'pending'), inArray(approvals.toolName, toolNames)));
  for (const { p } of rows) {
    if (p.kind === 'task') await stopTaskRun(p, reason);
    else await cancelPaused(p, reason);
  }
  return rows.length;
}

/** Why a new chat message must wait: a paused answer whose approvals are all decided hasn't continued yet. */
export async function chatBlocked(agentId: string): Promise<string | undefined> {
  const [m] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.agentId, agentId), eq(messages.status, 'resuming')))
    .limit(1);
  return m ? 'The previous answer is continuing after your approval; wait until it finishes.' : undefined;
}

/** Closes a chat answer that can't continue, with an error. Approved calls that never ran are cancelled. */
export async function failChatPaused(paused: PausedAnswer, error: string, now = new Date()): Promise<void> {
  await setStatus(and(eq(approvals.pausedAnswerId, paused.id), eq(approvals.status, 'approved')), 'cancelled', error, now);
  await setStatus(and(eq(approvals.pausedAnswerId, paused.id), eq(approvals.status, 'pending')), 'cancelled', error, now);
  await db.delete(pausedAnswers).where(eq(pausedAnswers.id, paused.id));
  if (paused.messageId) {
    const [m] = await db.select().from(messages).where(eq(messages.id, paused.messageId));
    if (m) await db.update(messages).set({ status: 'done', error, parts: await refreshApprovalParts(m.parts) }).where(eq(messages.id, m.id));
  }
}

/** After an answer ended: its approved calls that never ran (e.g. it was stopped first) are cancelled. */
export async function cancelLeftovers(pausedAnswerId: string, reason = 'The answer ended before this ran.'): Promise<void> {
  await setStatus(and(eq(approvals.pausedAnswerId, pausedAnswerId), inArray(approvals.status, ['approved', 'pending'])), 'cancelled', reason, new Date());
}

// ---------------------------------------------------------------------------
// Continuing

/** The approval ids the answer's last pause asked for: requested in the messages, not yet answered. */
export function openApprovalIds(msgs: unknown[]): string[] {
  const requested: string[] = [];
  const answered = new Set<string>();
  for (const m of msgs as { content?: unknown }[]) {
    if (!Array.isArray(m.content)) continue;
    for (const p of m.content as { type?: string; approvalId?: string; isAutomatic?: boolean }[]) {
      if (p.type === 'tool-approval-request' && p.approvalId && !p.isAutomatic) requested.push(p.approvalId);
      if (p.type === 'tool-approval-response' && p.approvalId) answered.add(p.approvalId);
    }
  }
  return requested.filter((id) => !answered.has(id));
}

/** The saved messages plus one `tool-approval-response` per decided approval of the last pause. */
export function withResponses(msgs: ModelMessage[], decided: Pick<Approval, 'id' | 'status' | 'reason'>[]): ModelMessage[] {
  const parts = decided.map((a) => ({
    type: 'tool-approval-response' as const,
    approvalId: a.id,
    approved: a.status === 'approved',
    ...(a.status !== 'approved' && a.reason ? { reason: a.reason } : {}),
  }));
  const out = [...msgs];
  const last = out.at(-1);
  // The SDK reads the responses from the last message; a step that also ran ungated calls
  // already ends with a tool message holding their results.
  if (last?.role === 'tool') out[out.length - 1] = { ...last, content: [...last.content, ...parts] };
  else out.push({ role: 'tool', content: parts });
  return out;
}

const resultError = (out: unknown): string | undefined => {
  const e = out && typeof out === 'object' ? (out as { error?: unknown }).error : undefined;
  return typeof e === 'string' ? e : undefined;
};

/**
 * Wraps each tool's execute so an approved call is marked `executing` before it runs and `done`
 * or `failed` after. A call whose approval isn't `approved` (e.g. cancelled meanwhile) doesn't run.
 */
export function guardTools(tools: ToolSet | undefined, pausedAnswerId: string): ToolSet | undefined {
  if (!tools) return tools;
  const out: ToolSet = {};
  for (const [name, t] of Object.entries(tools)) {
    const exec = (t as { execute?: (input: unknown, options: { toolCallId: string }) => unknown }).execute;
    if (!exec) {
      out[name] = t;
      continue;
    }
    out[name] = {
      ...t,
      execute: async (input: unknown, options: { toolCallId: string }) => {
        const [row] = await db
          .select()
          .from(approvals)
          // Screening approvals are about a result, not a call: they never gate a run.
          .where(and(eq(approvals.pausedAnswerId, pausedAnswerId), eq(approvals.toolCallId, options.toolCallId), isNull(approvals.screeningId)));
        if (!row) return exec(input, options);
        const now = new Date();
        const [claimed] = await setStatus(and(eq(approvals.id, row.id), eq(approvals.status, 'approved')), 'executing', undefined, now);
        if (!claimed) throw new Error(`This ${name} call was ${row.status} and did not run.`);
        try {
          const result = await exec(input, options);
          const err = resultError(result);
          await setStatus(eq(approvals.id, row.id), err ? 'failed' : 'done', err ?? null, new Date());
          return result;
        } catch (e) {
          await setStatus(eq(approvals.id, row.id), 'failed', e instanceof Error ? e.message : String(e), new Date());
          throw e;
        }
      },
    } as typeof t;
  }
  return out;
}

export type ContinueOptions = {
  /** The agent as it is now: only its tool overrides are used (stricter-only applies at once). */
  agent: Pick<Agent, 'toolRisk'>;
  tools: ToolSet | undefined;
  untrusted: { seen: boolean };
  /** Private connector data was read (docs/specs/2026-12-23-connectors.md). */
  priv: { seen: boolean };
  describe?: Describer;
  gateTasks?: boolean;
  connectorSeen?: { seen: boolean };
  /** The answer had the computer (docs/specs/2026-12-23-agent-computers.md). */
  computer?: { locked: () => Promise<boolean> };
  /** The answer had the browser (docs/specs/2026-12-23-agent-browser.md). */
  browser?: boolean;
  /** Screened agents (docs/specs/2026-12-24-screen-untrusted-text-before-the-agent-r.md). */
  screen?: ScreenContext;
  /** The safe zone (docs/specs/2026-12-24-safe-zone-for-screened-agents.md): from the agent's setting now. */
  zone?: boolean;
  /** Screen outgoing, from the agent's setting now. */
  screenOutgoing?: boolean;
  signal: AbortSignal;
  onPart?: (part: LivePart) => void;
  log?: Log;
};

/**
 * Continues a paused answer with the snapshot it paused with, and the decisions of its last
 * pause. The SDK runs approved calls, sends denied ones to the model as `execution-denied`, and
 * goes on. Throws when it can't start, e.g. "Can't continue: no API key for google".
 */
export async function continueAnswer(paused: PausedAnswer, opts: ContinueOptions): Promise<{ running: RunningAnswer; prompt: ModelMessage[] }> {
  const s = paused.snapshot;
  try {
    resolveModel(s.provider, s.model, s.level);
  } catch (err) {
    if (err instanceof ModelSelectionError && err.message.startsWith('No API key')) {
      throw new Error(`Can't continue: no API key for ${s.provider}`);
    }
    throw new Error(`Can't continue: ${err instanceof Error ? err.message : String(err)}`);
  }
  const ids = openApprovalIds(paused.messages);
  const rows = ids.length ? await db.select().from(approvals).where(inArray(approvals.id, ids)) : [];
  if (rows.some((r) => r.status === 'pending')) throw new Error('Some approvals are still pending.');
  const screened = await applyScreeningDecisions(paused);
  const msgs = screened.messages;
  const prompt = ids.length
    ? withResponses(msgs, ids.map((id) => rows.find((r) => r.id === id) ?? { id, status: 'cancelled' as const, reason: 'missing' }))
    : msgs;
  const running = runAnswer({
    agent: { provider: s.provider, model: s.model, level: s.level, webAccess: s.webAccess, instructions: '', toolRisk: opts.agent.toolRisk },
    fullSystem: s.system,
    messages: prompt,
    tools: guardTools(opts.tools, paused.id),
    signal: opts.signal,
    priorSteps: paused.steps,
    initialParts: screened.parts,
    untrusted: opts.untrusted,
    priv: opts.priv,
    describe: opts.describe,
    gateTasks: opts.gateTasks,
    connectorSeen: opts.connectorSeen,
    computer: opts.computer,
    browser: opts.browser,
    screen: opts.screen,
    zone: opts.zone,
    screenOutgoing: opts.screenOutgoing,
    decidedCallIds: new Set(rows.map((r) => r.toolCallId)),
    onPart: opts.onPart,
    log: opts.log,
  });
  // The approved flagged results are back in the prompt of an answer that started.
  if (screened.approvedIds.length) await setStatus(inArray(approvals.id, screened.approvedIds), 'done', null, new Date());
  return { running, prompt };
}

/** A screened output with Alfred's own notes (notes.ts) put back, as the tool returned it. */
function withStoredNotes(output: unknown, notes: unknown): unknown {
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  return isObject(output) && isObject(notes) ? { ...output, ...notes } : output;
}

/** The tool-result's output as the SDK stores it in a model message. */
const jsonOutput = (value: unknown) => ({ type: 'json' as const, value: (value ?? null) as never });

/**
 * The decided screening approvals of a paused answer, applied to its saved messages: an approved
 * flag gets the stored output back (in the zone, it raises no gate, like a pass); a rejected or
 * expired one gets the withheld text and the user's reason. Returns the approved ones' ids, which become `done` once the answer has started;
 * rejected and expired keep their status, which the Screening view shows.
 */
export async function applyScreeningDecisions(
  paused: Pick<PausedAnswer, 'id' | 'messages' | 'parts'>,
): Promise<{ messages: ModelMessage[]; parts: StoredPart[]; withheld: string[]; approvedIds: string[] }> {
  const rows = await db
    .select({ a: approvals, s: screenings })
    .from(approvals)
    .innerJoin(screenings, eq(approvals.screeningId, screenings.id))
    .where(and(eq(approvals.pausedAnswerId, paused.id), inArray(approvals.status, ['approved', 'rejected', 'expired', 'done'])));
  if (!rows.length) return { messages: paused.messages as ModelMessage[], parts: paused.parts, withheld: [], approvedIds: [] };
  const outputs = new Map<string, unknown>();
  const withheld: string[] = [];
  for (const { a, s } of rows) {
    if (a.status === 'approved' || a.status === 'done') outputs.set(a.toolCallId, withStoredNotes(s.output, s.notes));
    else {
      withheld.push(a.toolCallId);
      outputs.set(a.toolCallId, { withheld: WITHHELD_TEXT, ...(a.reason ? { reason: a.reason } : {}) });
    }
  }
  const messages = (paused.messages as ModelMessage[]).map((m) => {
    if (m.role !== 'tool') return m;
    let changed = false;
    const content = m.content.map((p) => {
      if (p.type !== 'tool-result' || !outputs.has(p.toolCallId)) return p;
      changed = true;
      return { ...p, output: jsonOutput(outputs.get(p.toolCallId)) };
    });
    return changed ? ({ ...m, content } as ModelMessage) : m;
  });
  const parts = paused.parts.map((p) =>
    p.type === 'data-activity' && withheld.includes(p.id) ? { ...p, data: { ...p.data, screened: 'withheld' as const } } : p,
  );
  const approvedIds = rows.filter(({ a }) => a.status === 'approved').map(({ a }) => a.id);
  return { messages, parts, withheld, approvedIds };
}

// ---------------------------------------------------------------------------
// Startup

export type RecoverOptions = {
  /** Closes a task run whose answer was continuing when the backend stopped. */
  closeTask: (paused: PausedAnswer, error: string) => Promise<void>;
  log?: Log;
  now?: Date;
};

/**
 * What a restart does. Pending approvals stay pending, and their answers stay paused. An answer
 * that was continuing (a paused row with no pending approvals) is never continued again, since
 * that could repeat calls that already ran: it's closed as failed. A task run whose approvals were
 * all decided but that never started continuing (still `awaiting_approval`) is left for the
 * scheduler to continue, since nothing of it ran. Calls that were executing
 * become failed, and a push names each one to check by hand.
 */
export async function recoverApprovals(opts: RecoverOptions): Promise<void> {
  const now = opts.now ?? new Date();
  const interrupted = await setStatus(eq(approvals.status, 'executing'), 'failed', INTERRUPTED_CALL, now);
  const rows = await db
    .select()
    .from(pausedAnswers)
    .where(sql`not exists (select 1 from approvals a where a.paused_answer_id = ${pausedAnswers.id} and a.status = 'pending')`);
  for (const p of rows) {
    if (p.kind === 'chat') await failChatPaused(p, INTERRUPTED_RESUME, now);
    else {
      if (p.taskRunId) {
        // Decided but never continued (e.g. waiting for a free run slot): nothing of it ran,
        // so the scheduler's loop continues it as usual.
        const [run] = await db.select({ status: taskRuns.status }).from(taskRuns).where(eq(taskRuns.id, p.taskRunId));
        if (run?.status === 'awaiting_approval') continue;
      }
      await setStatus(and(eq(approvals.pausedAnswerId, p.id), eq(approvals.status, 'approved')), 'cancelled', INTERRUPTED_RESUME, now);
      await opts.closeTask(p, INTERRUPTED_RESUME);
      await db.delete(pausedAnswers).where(eq(pausedAnswers.id, p.id));
    }
  }
  for (const a of interrupted) {
    const [agent] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, a.agentId));
    void sendPush({
      title: 'Check this action',
      body: `${agent?.name ?? 'An agent'}: ${a.summary} — interrupted by a restart; it may or may not have happened.`.slice(0, 200),
      url: '/#/approvals',
    }).catch((err) => opts.log?.(err, 'push failed'));
  }
}

// ---------------------------------------------------------------------------
// API

export type ApprovalJson = {
  id: string;
  agentId: string;
  agentName: string;
  /** The agent's tile look (docs/specs/2026-12-24-choose-an-icon-and-colour-for-each-agent.md). */
  agentIcon: string | null;
  agentHue: number | null;
  toolName: string;
  input: unknown;
  summary: string;
  details: Record<string, string> | null;
  status: ApprovalStatus;
  reason: string | null;
  origin: { kind: 'chat'; messageId: string | null } | { kind: 'task'; taskId: string | null; taskTitle: string | null; runId: string | null };
  createdAt: Date;
  decidedAt: Date | null;
  /** A result the screener flagged (docs/specs/2026-12-24-screen-untrusted-text-before-the-agent-r.md). */
  screening?: ScreeningJson;
};

/**
 * What the card shows about a flagged (or passed) result. `text` is the result as the screener read
 * it; `ranges` are its parts as [start, end) offsets into `text` (they overlap by 1,000 characters).
 * `text` is null once a pass's output was cleared after 30 days.
 */
export type ScreeningJson = {
  id: string;
  provider: string;
  model: string;
  verdict: 'pass' | 'flag';
  /** `out`: an outgoing check, whose text is the checked URL, text or command as is. */
  direction: 'in' | 'out';
  reason: string;
  failed: boolean;
  chunks: number;
  /** 1-based; null on a pass. */
  flaggedChunk: number | null;
  chunkVerdicts: ChunkVerdict[];
  text: string | null;
  ranges: [number, number][];
} & ScreeningQuoteJson;

/** The second opinion of a screening (docs/specs/2026-12-24-fewer-false-flags-from-the-screener.md). */
export type SecondOpinionJson = {
  provider: string;
  model: string;
  level: string;
  verdict: 'pass' | 'flag';
  reason: string;
  quote: string | null;
  quoteAt: number | null;
  quoteLength: number | null;
  failed: boolean;
  /** The second check's share of the row's cost. */
  cost: number | null;
};

/** The first screener's quote for the reported chunk (`quoteFound` null: no quote), and the second opinion (null when none ran). */
export type ScreeningQuoteJson = {
  quote: string | null;
  quoteFound: boolean | null;
  quoteAt: number | null;
  quoteLength: number | null;
  second: SecondOpinionJson | null;
};

type QuoteColumns = 'quote' | 'quoteFound' | 'quoteAt' | 'quoteLen' | 'secondProvider' | 'secondModel' | 'secondLevel' | 'secondVerdict';
type SecondColumns = 'secondReason' | 'secondQuote' | 'secondQuoteAt' | 'secondQuoteLen' | 'secondFailed' | 'secondCost';

/** The quote and second-opinion fields of a screenings row, as the API returns them. */
export function screeningQuoteJson(s: Pick<Screening, QuoteColumns | SecondColumns>): ScreeningQuoteJson {
  return {
    quote: s.quote,
    quoteFound: s.quoteFound,
    quoteAt: s.quoteAt,
    quoteLength: s.quoteLen,
    second:
      s.secondVerdict && s.secondProvider && s.secondModel
        ? {
            provider: s.secondProvider,
            model: s.secondModel,
            level: s.secondLevel ?? 'default',
            verdict: s.secondVerdict,
            reason: s.secondReason ?? '',
            quote: s.secondQuote,
            quoteAt: s.secondQuoteAt,
            quoteLength: s.secondQuoteLen,
            failed: s.secondFailed === true,
            cost: s.secondCost === null ? null : Number(s.secondCost),
          }
        : null,
  };
}

export function screeningJson(s: Screening): ScreeningJson {
  const text = s.output === null || s.output === undefined ? null : s.direction === 'out' && typeof s.output === 'string' ? s.output : screenedText(s.output);
  // An outgoing check reads its value whole, in one part.
  const ranges: [number, number][] = text === null ? [] : s.direction === 'out' ? [[0, text.length]] : chunkRanges(text.length);
  return {
    id: s.id,
    provider: s.provider,
    model: s.model,
    verdict: s.verdict,
    direction: s.direction,
    reason: s.reason,
    failed: s.failed,
    chunks: s.chunks,
    flaggedChunk: s.flaggedChunk,
    text,
    ranges,
    ...relocated(screeningQuoteJson(s), s.chunkVerdicts, text, ranges, s.flaggedChunk),
  };
}

/**
 * The quotes' offsets in `text` as served. Offsets are stored against the text the screener read,
 * but jsonb reorders an object's keys, so a stored object output can serialize differently: every
 * quote is looked up again in its chunk of the served text (findQuote), keeping what was stored
 * when there is no text.
 */
function relocated(q: ScreeningQuoteJson, chunks: ChunkVerdict[], text: string | null, ranges: [number, number][], flaggedChunk: number | null): ScreeningQuoteJson & { chunkVerdicts: ChunkVerdict[] } {
  if (text === null) return { ...q, chunkVerdicts: chunks };
  const find = (quote: string, i: number) => {
    const [a, b] = ranges[i] ?? [0, text.length];
    return findQuote(text, a, b, quote);
  };
  const check = (v: CheckVerdict, i: number): CheckVerdict => {
    if (v.quoteAt === undefined || !v.quote) return v;
    const { quoteAt: _a, quoteLength: _l, ...rest } = v;
    const m = find(v.quote, i);
    return m ? { ...rest, quoteAt: m.at, quoteLength: m.length } : rest;
  };
  const top = <T extends { quote: string | null; quoteAt: number | null; quoteLength: number | null }>(v: T, i: number): T => {
    if (v.quoteAt === null || !v.quote) return v;
    const m = find(v.quote, i);
    return { ...v, quoteAt: m?.at ?? null, quoteLength: m?.length ?? null };
  };
  // The reported chunk: the flagged one, or (overruled) the first the screener flagged.
  const reported = flaggedChunk !== null ? flaggedChunk - 1 : chunks.findIndex((c) => c.second);
  return {
    ...top(q, reported),
    second: q.second ? top(q.second, reported) : null,
    chunkVerdicts: chunks.map((c, i) => ({ ...check(c, i), ...(c.second ? { second: check(c.second, i) } : {}) })),
  };
}

export const RECENT_MS = 7 * 24 * 60 * 60_000;

/** Pending approvals, or those decided in the last 7 days; newest first. */
export async function listApprovals(which: 'pending' | 'recent', now = new Date()): Promise<ApprovalJson[]> {
  const rows = await db
    .select({ a: approvals, agentName: agents.name, agentIcon: agents.icon, agentHue: agents.hue, taskTitle: tasks.title, screening: screenings })
    .from(approvals)
    .innerJoin(agents, eq(approvals.agentId, agents.id))
    .leftJoin(tasks, eq(approvals.taskId, tasks.id))
    .leftJoin(screenings, eq(approvals.screeningId, screenings.id))
    .where(
      which === 'pending'
        ? eq(approvals.status, 'pending')
        : and(ne(approvals.status, 'pending'), isNotNull(approvals.decidedAt), gte(approvals.decidedAt, new Date(now.getTime() - RECENT_MS))),
    )
    .orderBy(desc(approvals.createdAt))
    .limit(200);
  return rows.map(({ a, agentName, agentIcon, agentHue, taskTitle, screening }) =>
    approvalJson(a, agentName, taskTitle, { icon: agentIcon, hue: agentHue }, screening),
  );
}

export function approvalJson(
  a: Approval,
  agentName: string,
  taskTitle: string | null = null,
  look: { icon: string | null; hue: number | null } = { icon: null, hue: null },
  screening: Screening | null = null,
): ApprovalJson {
  return {
    id: a.id,
    agentId: a.agentId,
    agentName,
    agentIcon: look.icon,
    agentHue: look.hue,
    toolName: a.toolName,
    input: a.input,
    summary: a.summary,
    details: a.details ?? null,
    status: a.status,
    reason: a.reason,
    origin: a.kind === 'chat' ? { kind: 'chat', messageId: a.messageId } : { kind: 'task', taskId: a.taskId, taskTitle, runId: a.taskRunId },
    createdAt: a.createdAt,
    decidedAt: a.decidedAt,
    ...(screening ? { screening: screeningJson(screening) } : {}),
  };
}

/** Pending approvals per agent, for the agent list. */
export const pendingApprovalsSql = sql<number>`(select count(*)::int from approvals ap where ap.agent_id = agents.id and ap.status = 'pending')`;
