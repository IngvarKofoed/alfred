/**
 * One chat answer: compaction when needed, the answer itself, and saving it; plus continuing a
 * chat answer that paused for approval (docs/specs/2026-12-22-tool-risk-and-approvals.md).
 * The agent's one-answer lock lives here, so a continuing answer holds it like a new one.
 */
import { randomUUID } from 'node:crypto';
import type { ModelMessage, UIMessage, UIMessageChunk } from 'ai';
import { and, eq } from 'drizzle-orm';
import type { Activity, ChatDataTypes, StoredPart } from './activity.js';
import {
  addCost,
  addTokens,
  cancelChatPaused,
  cancelLeftovers,
  chatBlocked,
  continueAnswer,
  failChatPaused,
  refreshApprovalParts,
  savePause,
  saveRefused,
  setResumer,
} from './approvals.js';
import { browserOn, browserTools, withBrowserCard } from './browser/tools.js';
import { computerOn, withExecCard, workspaceGate, workspaceTools } from './computer/tools.js';
import { answerPins, connectorDescriber, connectorFlags, connectorTools, type ContentFlags, type Pinned } from './connectors/connections.js';
import { activeHistory, chooseCutoff, compact, type CompactResult, latestCompaction, needsCompaction, taskTitles } from './compaction.js';
import { db } from './db/client.js';
import { type Agent, agents, messages, type PausedAnswer, pausedAnswers, pausedScreened } from './db/schema.js';
import { toModelMessages } from './history.js';
import { historyTools } from './historySearch.js';
import { contextWindowFor, resolveModel, taskSupport } from './llm.js';
import { memoryPrompt, memoryTool, WEB_WRITE_BLOCK } from './memory.js';
import { answerError, errorText, isPaused, maxStepsFor, mergeTools, runAnswer } from './runner.js';
import { cleanTools, newScreenContext, type ScreenContext, screenerOf, screenTools } from './screener.js';
import { chatTaskTools, openTasks, tasksPrompt } from './taskTools.js';
import { canMixTools, toolsFor } from './tools.js';

export type ChatUIMessage = UIMessage<Record<string, unknown>, ChatDataTypes>;
type Log = (err: unknown, msg: string) => void;

/** Generations in progress, by agent id. One at a time per agent keeps the history in order. */
export const running = new Map<string, AbortController>();

const deps: { stopRun: (taskId: string) => void; log: Log } = {
  stopRun: () => {},
  log: (err, msg) => console.error(msg, err),
};

/** Wires the chat to the scheduler (stopping task runs) and the server's log. */
export function configureChat(d: Partial<typeof deps>): void {
  Object.assign(deps, d);
}

/** Whether the agent's model gets the memory and search_history tools (not when it can't mix tools). */
export function hasMemoryTools(agent: Pick<Agent, 'provider' | 'model'>): boolean {
  return canMixTools(agent.provider, agent.model);
}

/** The chat system prompt after the preamble and instructions: memory, then tasks. */
export async function chatSystem(agent: Agent): Promise<string> {
  return [
    await memoryPrompt(agent.id, hasMemoryTools(agent) ? 'write' : 'none'),
    tasksPrompt(await openTasks(agent.id), taskSupport(agent.provider, agent.model)),
  ].join('\n\n');
}

/** The tools of one chat answer. */
export function chatTools(
  agent: Pick<Agent, 'id' | 'name' | 'provider' | 'model' | 'webAccess'>,
  messageId: string,
  untrusted: { seen: boolean },
  priv: { seen: boolean } = { seen: false },
  pinned: Pinned[] = [],
  connectorSeen: { seen: boolean } = { seen: false },
  computer = false,
  browser = false,
  screen?: ScreenContext,
  /** The safe zone; a resumed answer that paused unscreened is screened but not in the zone. */
  zone = Boolean(screen),
) {
  const support = taskSupport(agent.provider, agent.model);
  const flags: ContentFlags = { untrusted, priv, connector: connectorSeen };
  // A screened agent's safe zone (docs/specs/2026-12-24-safe-zone-for-screened-agents.md): the
  // flags are recorded as without screening; only the gates ignore them.
  const tools = mergeTools(
    toolsFor(agent, { zone }),
    connectorTools(agent.id, pinned, flags),
    computer ? workspaceTools(agent.id, { untrusted, priv }, { show: true }) : undefined,
    browser ? browserTools(agent, { untrusted, priv }, { source: 'chat' }) : undefined,
    support.ok
      ? chatTaskTools(agent, {
          stopRun: (id) => deps.stopRun(id),
          privateSeen: () => priv.seen,
          // A flagged task's notes are private data written after untrusted content.
          onPrivateRead: () => {
            priv.seen = true;
            untrusted.seen = true;
            connectorSeen.seen = true;
          },
        })
      : undefined,
    hasMemoryTools(agent)
      ? memoryTool(
          agent.id,
          zone
            ? // The zone has no write block: a write after web content is marked instead.
              { source: 'chat', messageId, afterWeb: () => untrusted.seen }
            : { source: 'chat', messageId, writeBlock: () => (untrusted.seen ? WEB_WRITE_BLOCK : undefined) },
        )
      : undefined,
    hasMemoryTools(agent) ? historyTools(agent.id) : undefined,
  );
  // Cleaned under screening, so the screener and the agent read the same cleaned text.
  const cleaned = cleanTools(tools);
  return screen ? screenTools(cleaned, screen) : cleaned;
}

export type ChatWriter = { write: (chunk: UIMessageChunk<Record<string, unknown>, ChatDataTypes>) => void };

/**
 * Generates and saves one answer to the user message already stored. Streams to `writer`. A
 * paused answer is saved (with its approval parts, status `awaiting_approval`) before this returns.
 */
export async function chatAnswer(
  agent: Agent,
  opts: { userMessageId: string; assistantId: string; controller: AbortController; writer: ChatWriter; log: Log; produced: { provider: string; model: string; level: string } },
): Promise<void> {
  const { assistantId, controller, writer, log, produced } = opts;
  const save = async (values: Partial<typeof messages.$inferInsert>) => {
    try {
      await db.insert(messages).values({ id: assistantId, agentId: agent.id, role: 'assistant', content: '', ...produced, ...values });
    } catch (err) {
      log(err, 'saving the answer failed');
    }
  };

  writer.write({ type: 'start', messageId: assistantId, messageMetadata: produced });
  const prefix: StoredPart[] = [];

  let latest = await latestCompaction(agent.id);
  let history = await activeHistory(agent.id, latest);
  const titles = await taskTitles(agent.id);
  let system = await chatSystem(agent);

  // What a compaction that wrote no row spent; it goes on the answer, so it still counts as chat cost.
  let compactCost: number | null = null;

  // Only when something would be summarized: a big system prompt alone isn't fixed by compacting.
  const contextWindow = contextWindowFor(agent.provider, agent.model);
  if (
    needsCompaction(agent, history, latest, titles, system.length + agent.instructions.length) &&
    chooseCutoff(history, contextWindow, 'auto', titles)
  ) {
    const part: { type: 'data-activity'; id: string; data: Activity } = {
      type: 'data-activity',
      id: `compact-${assistantId}`,
      data: { kind: 'compact', state: 'running' },
    };
    prefix.push(part);
    writer.write({ ...part });
    let r: CompactResult;
    try {
      r = await compact(agent, { mode: 'auto', signal: controller.signal, pendingId: opts.userMessageId, messageId: assistantId, log });
    } catch (err) {
      // E.g. a database error: the answer still proceeds uncompacted.
      log(err, 'compaction failed');
      r = controller.signal.aborted ? { status: 'stopped', cost: null } : { status: 'error', error: errorText(err), cost: null };
    }
    if (r.status === 'error' || r.status === 'stopped') compactCost = r.cost;
    if (r.status === 'done') {
      part.data = { kind: 'compact', state: 'done', summaryId: r.compaction.id, ...(r.compaction.saved ? { saved: r.compaction.saved } : {}) };
      latest = r.compaction;
      history = await activeHistory(agent.id, latest);
      system = await chatSystem(agent); // the flush may have changed memory
    } else if (r.status === 'nothing') {
      part.data = { kind: 'compact', state: 'error', error: 'There is too little conversation to summarize.' };
    } else if (r.status === 'error') {
      part.data = { kind: 'compact', state: 'error', error: r.error };
    } else {
      part.data = { kind: 'compact', state: 'error', error: 'Stopped.' };
    }
    writer.write({ ...part });
    if (r.status === 'stopped') {
      // Stop during compaction: no compaction row, and the answer doesn't start.
      writer.write({ type: 'finish', messageMetadata: { ...produced, error: 'Stopped.' } });
      await save({ parts: prefix, error: 'Stopped.', cost: compactCost });
      return;
    }
  }

  const modelMessages: ModelMessage[] = toModelMessages(history, titles, latest && { summary: latest.summary, throughCreatedAt: latest.throughCreatedAt });
  const untrusted = { seen: false };
  const priv = { seen: false };
  const pinned = await answerPins(agent);
  const connectorSeen = { seen: false };
  const computer = await computerOn(agent);
  const browser = await browserOn(agent);
  const screener = screenerOf(agent);
  const screen = screener ? newScreenContext(screener, { agentId: agent.id, kind: 'chat', messageId: assistantId }) : undefined;
  const tools = chatTools(agent, assistantId, untrusted, priv, pinned, connectorSeen, computer, browser, screen);

  const answer = runAnswer({
    agent,
    system,
    messages: modelMessages,
    tools,
    signal: controller.signal,
    untrusted,
    priv,
    connectors: connectorFlags(pinned),
    describe: withBrowserCard(agent.id, withExecCard(connectorDescriber(agent.id, pinned))),
    gateTasks: true,
    connectorSeen,
    computer: computer ? workspaceGate(agent.id) : undefined,
    browser,
    screen,
    zone: Boolean(screen),
    screenOutgoing: Boolean(screen) && agent.screenOutgoing,
    onPart: (part) => writer.write({ ...part }),
    log,
  });
  let streamError: string | null = null;
  const [, o] = await Promise.all([
    (async () => {
      try {
        for await (const chunk of answer.result.toUIMessageStream<ChatUIMessage>({
          sendStart: false, // sent above, before any compaction row
          sendReasoning: true,
          sendSources: false, // the backend sends its own, filtered list at the end
          sendFinish: false,
          onError: errorText,
        })) {
          writer.write(chunk);
        }
      } catch (err) {
        log(err, 'generation failed');
        streamError = errorText(err);
      }
    })(),
    answer.outcome,
  ]);
  const cost = o.cost === null && compactCost === null ? null : addCost(o.cost, compactCost);
  const parts = [...prefix, ...o.parts];
  await saveRefused({ agentId: agent.id, kind: 'chat', messageId: assistantId }, o.refused).catch((err) => log(err, 'saving refused calls failed'));

  if (isPaused(o) && !streamError) {
    // Saved before the stream closes: the chat reloads when it ends and starts polling.
    await save({
      content: o.text,
      reasoning: o.reasoning || null,
      parts,
      sources: o.sources.length ? o.sources : null,
      inputTokens: o.inputTokens ?? null,
      outputTokens: o.outputTokens ?? null,
      cost,
      status: 'awaiting_approval',
    });
    try {
      await savePause({
        agent,
        kind: 'chat',
        messageId: assistantId,
        messages: [...modelMessages, ...o.responseMessages],
        parts,
        inputTokens: o.inputTokens ?? null,
        outputTokens: o.outputTokens ?? null,
        contextTokens: o.contextTokens ?? null,
        cost,
        steps: o.steps,
        snapshot: {
          system: answer.system,
          provider: agent.provider,
          model: agent.model,
          level: answer.produced.level,
          webAccess: agent.webAccess,
          untrustedSeen: untrusted.seen,
          privateSeen: priv.seen,
          ...(screen ? { screened: true } : {}),
          connectorSeen: connectorSeen.seen,
          connections: pinned,
          computer,
          browser,
        },
        pending: o.pending,
        log,
      });
    } catch (err) {
      log(err, 'saving the paused answer failed');
      await db.update(messages).set({ status: 'done', error: 'Saving the approval request failed.' }).where(eq(messages.id, assistantId));
    }
    if (o.sources.length) writer.write({ type: 'data-sources', id: 'sources', data: { sources: o.sources } });
    writer.write({
      type: 'finish',
      messageMetadata: { ...produced, inputTokens: o.inputTokens, outputTokens: o.outputTokens, status: 'awaiting_approval' },
    });
    return;
  }

  const error = answerError({ ...o, error: o.error ?? streamError }, maxStepsFor(computer, browser));
  if (o.sources.length) writer.write({ type: 'data-sources', id: 'sources', data: { sources: o.sources } });
  writer.write({
    type: 'finish',
    messageMetadata: {
      ...produced,
      inputTokens: o.inputTokens,
      outputTokens: o.outputTokens,
      ...(error ? { error } : {}),
    },
  });

  await save({
    content: o.text,
    reasoning: o.reasoning || null,
    parts,
    sources: o.sources.length ? o.sources : null,
    inputTokens: o.inputTokens ?? null,
    outputTokens: o.outputTokens ?? null,
    contextTokens: error ? null : (o.contextTokens ?? null),
    cost,
    error,
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Set on shutdown, so a resume waiting for the lock gives up. */
export const chatShutdown = { stopping: false };

/**
 * Continues a paused chat answer once its approvals are decided. Takes the agent's one-answer
 * lock (waiting for an answer in progress), and appends to the same message.
 */
export async function resumeChat(pausedIn: PausedAnswer): Promise<void> {
  const agentId = pausedIn.agentId;
  while (running.has(agentId)) {
    if (chatShutdown.stopping) return;
    await sleep(200);
  }
  const controller = new AbortController();
  running.set(agentId, controller);
  try {
    // Cancelled (a new message), or the agent deleted, while waiting for the lock.
    const [paused] = await db.select().from(pausedAnswers).where(eq(pausedAnswers.id, pausedIn.id));
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    if (!paused || !agent || !paused.messageId) {
      // Never leave the message `resuming`: that would refuse every later chat message.
      if (pausedIn.messageId) {
        await db
          .update(messages)
          .set({ status: 'done' })
          .where(and(eq(messages.id, pausedIn.messageId), eq(messages.status, 'resuming')));
      }
      return;
    }
    try {
      await continuePaused(paused, agent, controller);
    } catch (err) {
      // E.g. a database error mid-way: close the answer rather than leave the chat blocked.
      deps.log(err, 'continuing a chat answer failed');
      await failChatPaused(paused, errorText(err)).catch((e) => deps.log(e, 'closing a chat answer failed'));
    }
  } finally {
    running.delete(agentId);
  }
}

/** The snapshot without the marks that it was screened (set again only when it still is). */
function withoutScreenedMark(s: PausedAnswer['snapshot']): PausedAnswer['snapshot'] {
  const { screened: _screened, unscreenedSeen: _unscreened, ...rest } = s;
  return rest;
}

/** The resume itself, under the lock. */
async function continuePaused(paused: PausedAnswer, agent: Agent, controller: AbortController): Promise<void> {
  const messageId = paused.messageId!;
  const s = paused.snapshot;
  const untrusted = { seen: s.untrustedSeen };
  const priv = { seen: s.privateSeen ?? false };
  const connectorSeen = { seen: s.connectorSeen ?? false };
  // The connections the answer paused with: their tools are always defined, and fail cleanly
  // when the connection was removed or changed meanwhile.
  const pinned = s.connections ?? [];
  // The computer it paused with: its tools fail cleanly when it was turned off meanwhile.
  const computer = s.computer ?? false;
  const browser = s.browser ?? false;
  // Screening and the zone follow the agent's setting now.
  const screener = screenerOf(agent);
  const screen = screener ? newScreenContext(screener, { agentId: agent.id, kind: 'chat', messageId }) : undefined;
  // Only an answer that was screened when it paused resumes in the zone: one that paused unscreened
  // may already hold unscreened text, so its gates stay (its new results are still screened).
  const zone = Boolean(screen) && pausedScreened(s);
  const tools = chatTools(
    { id: agent.id, name: agent.name, provider: s.provider, model: s.model, webAccess: s.webAccess },
    messageId,
    untrusted,
    priv,
    pinned,
    connectorSeen,
    computer,
    browser,
    screen,
    zone,
  );
  const log = deps.log;

  let started: Awaited<ReturnType<typeof continueAnswer>>;
  try {
    started = await continueAnswer(paused, {
      agent,
      tools,
      untrusted,
      priv,
      describe: withBrowserCard(agent.id, withExecCard(connectorDescriber(agent.id, pinned))),
      gateTasks: true,
      connectorSeen,
      computer: computer ? workspaceGate(agent.id) : undefined,
      browser,
      screen,
      zone,
      screenOutgoing: zone && agent.screenOutgoing,
      signal: controller.signal,
      log,
    });
  } catch (err) {
    await failChatPaused(paused, errorText(err));
    return;
  }
  // Nobody reads the UI stream of a continued answer; the open chat polls.
  const o = await started.running.outcome;
  await saveRefused({ agentId: agent.id, kind: 'chat', messageId }, o.refused).catch((err) => log(err, 'saving refused calls failed'));
  const totals = {
    inputTokens: addTokens(paused.inputTokens, o.inputTokens),
    outputTokens: addTokens(paused.outputTokens, o.outputTokens),
    cost: addCost(paused.cost, o.cost),
  };
  if (isPaused(o)) {
    await db
      .update(messages)
      .set({
        content: o.text,
        reasoning: o.reasoning || null,
        parts: await refreshApprovalParts(o.parts),
        sources: o.sources.length ? o.sources : null,
        ...totals,
        status: 'awaiting_approval',
      })
      .where(eq(messages.id, messageId));
    await savePause({
      agent,
      kind: 'chat',
      messageId,
      messages: [...started.prompt, ...o.responseMessages],
      parts: o.parts,
      ...totals,
      contextTokens: paused.contextTokens,
      steps: paused.steps + o.steps,
      snapshot: {
        ...withoutScreenedMark(s),
        untrustedSeen: untrusted.seen,
        privateSeen: priv.seen,
        connectorSeen: connectorSeen.seen,
        // Screened throughout so far: only then may it continue in the zone.
        ...(zone ? { screened: true } : {}),
      },
      pending: o.pending,
      replaceId: paused.id,
      log,
    });
    // Pending approvals again: refresh the message's parts now that the new rows exist.
    await db.update(messages).set({ parts: await refreshApprovalParts(o.parts) }).where(eq(messages.id, messageId));
    return;
  }
  const error = answerError({ ...o, steps: paused.steps + o.steps }, maxStepsFor(computer, browser));
  await cancelLeftovers(paused.id);
  await db.delete(pausedAnswers).where(eq(pausedAnswers.id, paused.id));
  await db
    .update(messages)
    .set({
      content: o.text,
      reasoning: o.reasoning || null,
      parts: await refreshApprovalParts(o.parts),
      sources: o.sources.length ? o.sources : null,
      ...totals,
      contextTokens: error ? null : paused.contextTokens,
      error,
      status: 'done',
    })
    .where(eq(messages.id, messageId));
}

/** The user message posted when the user returns control after a chat answer asked for takeover. */
export const RETURNED_CONTROL_TEXT = 'I\'ve returned control of the browser.';

/**
 * Posts a user message on the user's behalf and answers it, as a message from the chat would
 * (docs/specs/2026-12-23-agent-browser.md: "I've returned control of the browser."). Waits for an
 * answer in progress to finish (at most `waitMs`); cancels a paused chat answer like a new message.
 * Nobody reads the stream; the open chat polls. Returns whether an answer started.
 */
export async function postUserMessage(agentId: string, text: string, opts: { waitMs?: number } = {}): Promise<boolean> {
  const deadline = Date.now() + (opts.waitMs ?? 5 * 60_000);
  while (running.has(agentId)) {
    if (chatShutdown.stopping || Date.now() >= deadline) return false;
    await sleep(200);
  }
  const controller = new AbortController();
  running.set(agentId, controller);
  try {
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    if (!agent) return false;
    let level: string;
    try {
      level = resolveModel(agent.provider, agent.model, agent.level).level;
    } catch (err) {
      deps.log(err, 'posting a message: the agent\'s model can\'t be used');
      return false;
    }
    if (await chatBlocked(agentId)) return false;
    await cancelChatPaused(agentId);
    const userMessageId = randomUUID();
    await db.insert(messages).values({ id: userMessageId, agentId, role: 'user', content: text });
    await chatAnswer(agent, {
      userMessageId,
      assistantId: randomUUID(),
      controller,
      writer: { write: () => {} },
      log: deps.log,
      produced: { provider: agent.provider, model: agent.model, level },
    });
    return true;
  } finally {
    running.delete(agentId);
  }
}

setResumer('chat', resumeChat);
