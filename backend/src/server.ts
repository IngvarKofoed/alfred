import { randomUUID } from 'node:crypto';
import { createUIMessageStream, pipeUIMessageStreamToResponse } from 'ai';
import { and, asc, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyReply } from 'fastify';
import { z } from 'zod';
import { parseRange, usageReport } from './usage.js';
import {
  approvalJson,
  cancelChatPaused,
  cancelPendingForTools,
  chatBlocked,
  decide,
  listApprovals,
  pendingApprovalsSql,
  SETTINGS_CHANGED_REASON,
  setApprovalLog,
  settleResumes,
} from './approvals.js';
import { leases } from './browser/lease.js';
import { BrowserError, browsers, createBrowserManager, setBrowserManager } from './browser/manager.js';
import { browserRoutes } from './browser/routes.js';
import { chatAnswer, chatShutdown, type ChatUIMessage, configureChat, postUserMessage, RETURNED_CONTROL_TEXT, running } from './chat.js';
import { compact } from './compaction.js';
import { ComputerError, computers, createComputerManager, LONG_ACTIONS, setComputerManager } from './computer/manager.js';
import { fileRoutes } from './computer/routes.js';
import {
  connect,
  ConnectionApiError,
  listConnections,
  removeConnection,
  resourcesOf,
  setConfig,
  setConnectionLog,
  splitStoredConnections,
} from './connectors/connections.js';
import { connectorList, getConnector } from './connectors/index.js';
import { chatCostToday, taskCostToday } from './cost.js';
import { db } from './db/client.js';
import { agents, compactions, messages, type Agent, type Task, type TaskRun, taskRuns, tasks } from './db/schema.js';
import { isNotice } from './history.js';
import { deleteFile, ensureMemoryFile, listEvents, listFiles, memoryEventJson, putFile } from './memory.js';
import { availableProviders, ModelSelectionError, resolveModel, taskSupport } from './llm.js';
import { listScreenings, parseFilter, screeningDetail } from './screeningLog.js';
import { applyZoneDefaults, applyZoneDefaultsAll, screenerRefusal } from './screener.js';
import { deleteSubscription, pushPublicKey, saveSubscription, unreadSql } from './notify.js';
import { errorText } from './runner.js';
import { checkToolRisk, toolList } from './risk.js';
import { resumeTime } from './schedule.js';
import { speechRoutes, sttRefusal } from './speech.js';
import { unlockTask, userEditPatch } from './taskTools.js';
import { createScheduler, taskMemory } from './scheduler.js';
import { secretKey } from './secrets.js';

// A set but invalid ALFRED_SECRET_KEY stops startup here, with a clear error.
secretKey();
// Connections stored before settings existed: move iCloud's Apple ID out of the credentials.
{
  const split = await splitStoredConnections();
  if (split) console.log(`Moved settings out of the credentials of ${split} connection(s).`);
}

const app = Fastify({ logger: true });

const appLog = (err: unknown, msg: string) => app.log.error({ err }, msg);
const scheduler = createScheduler({ log: appLog });
// stopTask now also closes a run waiting for approval (database work), so it can reject.
configureChat({ stopRun: (id) => void scheduler.stopTask(id).catch((err) => appLog(err, 'stopping a task run failed')), log: appLog });
setApprovalLog(appLog);
setConnectionLog(appLog);
setComputerManager(createComputerManager({ log: appLog }));
setBrowserManager(createBrowserManager({ log: appLog }));
// The VNC proxy (docs/specs/2026-12-23-agent-browser.md).
await app.register(fastifyWebsocket);
// Return Control after a chat answer asked for takeover: the agent carries on by itself, as if
// the user had said so. A takeover the user started or one a task run asked for posts nothing, and
// so does one that ended by itself (timing out, or leaving the Browser view): only Return Control
// says the step is done.
leases.current.setReturnHook((agentId, { requested, reason }) => {
  if (requested !== 'chat' || reason !== 'returned') return;
  void postUserMessage(agentId, RETURNED_CONTROL_TEXT).catch((err) => appLog(err, 'resuming the chat after a takeover failed'));
});

const agentInput = z.object({
  name: z.string().trim().min(1).max(100),
  instructions: z.string().max(50_000).default(''),
  provider: z.string().min(1),
  model: z.string().min(1),
  level: z.string().min(1).default('default'),
  webAccess: z.boolean().default(true),
  dailyBudgetUsd: z.coerce.number().min(0).max(1000).default(10),
  /** Tools raised above their default level; stricter only (docs/specs/2026-12-22-tool-risk-and-approvals.md). */
  toolRisk: z.record(z.string(), z.string()).default({}),
  /**
   * Screening (docs/specs/2026-12-24-screen-untrusted-text-before-the-agent-r.md): needs the browser,
   * which a new agent doesn't have yet, so `applyZoneDefaults` turns both on after creation
   * (docs/specs/2026-12-24-safe-zone-for-screened-agents.md).
   */
  screening: z.boolean().default(false),
  screenerProvider: z.string().min(1).nullable().default(null),
  screenerModel: z.string().min(1).nullable().default(null),
  /** Screen outgoing: only with screening. */
  screenOutgoing: z.boolean().default(false),
  /** The second opinion on every flag; all null is Default (docs/specs/2026-12-24-fewer-false-flags-from-the-screener.md). */
  secondProvider: z.string().min(1).nullable().default(null),
  secondModel: z.string().min(1).nullable().default(null),
  secondLevel: z.string().min(1).nullable().default(null),
  /** The tile's look; null is the letter and the hashed colour (docs/specs/2026-12-24-choose-an-icon-and-colour-for-each-agent.md). */
  icon: z.string().regex(/^[a-z0-9-]{1,64}$/).nullable().default(null),
  hue: z.number().int().min(0).max(359).nullable().default(null),
  /** Voice input's speech-to-text model, as a pair; both null is Off (docs/specs/2026-12-25-voice-input-in-chat.md). */
  sttProvider: z.string().min(1).nullable().default(null),
  sttModel: z.string().min(1).nullable().default(null),
});

/** Like agentInput, but without defaults: a field left out of a PATCH must stay unchanged. */
const agentPatch = agentInput
  .extend({
    instructions: z.string().max(50_000),
    level: z.string().min(1),
    webAccess: z.boolean(),
    dailyBudgetUsd: z.coerce.number().min(0).max(1000),
    toolRisk: z.record(z.string(), z.string()),
    screening: z.boolean(),
    screenerProvider: z.string().min(1).nullable(),
    screenerModel: z.string().min(1).nullable(),
    screenOutgoing: z.boolean(),
    secondProvider: z.string().min(1).nullable(),
    secondModel: z.string().min(1).nullable(),
    secondLevel: z.string().min(1).nullable(),
    icon: z.string().regex(/^[a-z0-9-]{1,64}$/).nullable(),
    hue: z.number().int().min(0).max(359).nullable(),
    sttProvider: z.string().min(1).nullable(),
    sttModel: z.string().min(1).nullable(),
  })
  .partial();

/** 400 when the screener settings can't be saved (see `screenerRefusal`). */
async function checkScreener(agentId: string | null, before: Parameters<typeof screenerRefusal>[0], patch: Parameters<typeof screenerRefusal>[1]): Promise<void> {
  const browserOn = agentId ? await browsers.current.enabled(agentId) : false;
  const error = screenerRefusal(before, patch, browserOn);
  if (error) throw new BadRequest(error);
}

/** 400 when the voice input pair can't be saved (see `sttRefusal`). */
function checkStt(before: Parameters<typeof sttRefusal>[0], patch: Parameters<typeof sttRefusal>[1]): void {
  const error = sttRefusal(before, patch);
  if (error) throw new BadRequest(error);
}

/** The overrides as stored, or throws a 400 when one would lower a level or names an unknown tool. */
function toolRiskOf(map: Record<string, string>): Agent['toolRisk'] {
  const error = checkToolRisk(map);
  if (error) throw new BadRequest(error);
  return map as Agent['toolRisk'];
}

class BadRequest extends Error {}

const chatInput = z.object({
  id: z.string().min(1).max(100),
  text: z.string().trim().min(1).max(200_000),
});

function badRequest(reply: FastifyReply, error: string) {
  return reply.code(400).send({ error });
}

async function findAgent(id: string): Promise<Agent | undefined> {
  if (!z.uuid().safeParse(id).success) return undefined;
  const [agent] = await db.select().from(agents).where(eq(agents.id, id));
  return agent;
}

/** Checks the provider/model/level and returns the level that will actually be used. */
function checkSelection(provider: string, model: string, level: string): string {
  return resolveModel(provider, model, level).level;
}

app.setErrorHandler((err, _req, reply) => {
  if (err instanceof ModelSelectionError || err instanceof BadRequest) return badRequest(reply, err.message);
  if (err instanceof ComputerError || err instanceof BrowserError) return reply.code(err.code).send({ error: err.message });
  if (err instanceof ConnectionApiError) {
    return reply.code(err.code).send({ error: err.message, ...(err.status ? { status: err.status } : {}) });
  }
  if (err instanceof z.ZodError) return badRequest(reply, z.prettifyError(err));
  // Fastify's own client errors (malformed JSON, body too large, ...) keep their status.
  const status = (err as { statusCode?: unknown }).statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return reply.code(status).send({ error: (err as Error).message });
  }
  app.log.error(err);
  return reply.code(500).send({ error: 'Internal server error' });
});

app.get('/api/health', async () => ({ ok: true }));

app.get('/api/models', async () => availableProviders());

// Written out in full: Drizzle drops the table names of columns inside a select, and both have "agent"/"id" columns.
const lastMessageAt = sql<Date | string | null>`(select max(m.created_at) from messages m where m.agent_id = agents.id)`;

/** Agents with the time of their newest message, for the sidebar's unread dot. */
app.get('/api/agents', async () => {
  const rows = await db
    .select({ ...getTableColumns(agents), lastMessageAt, pendingApprovals: pendingApprovalsSql, unread: unreadSql })
    .from(agents)
    .orderBy(asc(agents.createdAt));
  // A raw subquery comes back as a string; send ISO like the other timestamps.
  return rows.map((r) => ({
    ...r,
    lastMessageAt: r.lastMessageAt ? new Date(r.lastMessageAt).toISOString() : null,
    pendingApprovals: Number(r.pendingApprovals ?? 0),
    unread: Boolean(r.unread),
    takeoverRequested: leases.current.takeoverRequested(r.id),
    seenAt: r.seenAt ? new Date(r.seenAt).toISOString() : null,
  }));
});

/** The owner has this chat on screen: unread is measured from now, by the database clock. */
app.post<{ Params: { id: string } }>('/api/agents/:id/seen', async (req, reply) => {
  if (!z.uuid().safeParse(req.params.id).success) return reply.code(404).send({ error: 'Agent not found' });
  const updated = await db.update(agents).set({ seenAt: sql`now()` }).where(eq(agents.id, req.params.id)).returning({ id: agents.id });
  return updated.length ? reply.code(204).send() : reply.code(404).send({ error: 'Agent not found' });
});

app.post('/api/agents', async (req, reply) => {
  const input = agentInput.parse(req.body);
  const level = checkSelection(input.provider, input.model, input.level);
  const toolRisk = toolRiskOf(input.toolRisk);
  await checkScreener(null, null, input);
  checkStt(null, input);
  const [inserted] = await db
    .insert(agents)
    .values({ ...input, level, toolRisk, screeningSince: input.screening ? new Date() : null })
    .returning();
  await ensureMemoryFile(inserted!.id);
  // Browser and screening on by default (docs/specs/2026-12-24-safe-zone-for-screened-agents.md).
  // Creation never fails because of it: an agent the defaults couldn't reach gets them at the next boot.
  await applyZoneDefaults(inserted!.id).catch((err) => appLog(err, 'applying the browser and screening defaults failed'));
  const agent = (await findAgent(inserted!.id)) ?? inserted;
  return reply.code(201).send(agent);
});

app.get<{ Params: { id: string } }>('/api/agents/:id', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  return agent ?? reply.code(404).send({ error: 'Agent not found' });
});

app.patch<{ Params: { id: string } }>('/api/agents/:id', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  const patch = agentPatch.parse(req.body);
  const merged = { ...agent, ...patch };
  const level = checkSelection(merged.provider, merged.model, merged.level);
  const { toolRisk: riskInput, ...rest } = patch;
  const toolRisk = riskInput === undefined ? undefined : toolRiskOf(riskInput);
  await checkScreener(agent.id, agent, patch);
  checkStt(agent, patch);
  // "On since": set when screening is turned on, cleared when it's turned off.
  const screeningSince = merged.screening === agent.screening ? undefined : merged.screening ? new Date() : null;
  // Screen outgoing needs screening: turning screening off clears it.
  const outgoing = merged.screening ? {} : { screenOutgoing: false };
  const [updated] = await db
    .update(agents)
    .set({ ...rest, level, ...(toolRisk ? { toolRisk } : {}), ...(screeningSince !== undefined ? { screeningSince } : {}), ...outgoing, updatedAt: new Date() })
    .where(eq(agents.id, agent.id))
    .returning();
  return updated;
});

app.delete<{ Params: { id: string } }>('/api/agents/:id', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  // Don't keep generating (and paying for) an answer nobody can see.
  running.get(agent.id)?.abort();
  await scheduler.stopAgent(agent.id);
  // Its container, network and workspace volume (docs/specs/2026-12-23-agent-computers.md).
  await computers.current.remove(agent.id);
  // Its browser container, network and profile volume, and its lease (docs/specs/2026-12-23-agent-browser.md).
  await browsers.current.remove(agent.id);
  await db.delete(agents).where(eq(agents.id, agent.id));
  return reply.code(204).send();
});

/**
 * The conversation. Each message also has `taskTitle` (the title of the task it came from,
 * if any) and `system` (true for backend notices, which have no provider).
 */
app.get<{ Params: { id: string } }>('/api/agents/:id/messages', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  const rows = await db
    .select({ ...getTableColumns(messages), taskTitle: tasks.title })
    .from(messages)
    .leftJoin(tasks, eq(messages.taskId, tasks.id))
    .where(eq(messages.agentId, agent.id))
    .orderBy(asc(messages.createdAt), asc(messages.id));
  return rows.map((m) => ({ ...m, system: isNotice(m) }));
});

/**
 * Sends one user message to the agent and streams the answer as an AI SDK UI message stream.
 * The client sends only the new message; the history is loaded from the database. When the
 * prompt would pass the compaction trigger, the conversation is compacted first, shown as a
 * `compact` activity row before the answer (docs/specs/2026-12-22-memory-and-compaction.md).
 * A chat answer paused for approval is cancelled by the new message, unless all its approvals
 * are already decided: then it's about to continue, and the message gets 409
 * (docs/specs/2026-12-22-tool-risk-and-approvals.md).
 */
app.post<{ Params: { id: string } }>('/api/agents/:id/chat', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  const input = chatInput.parse(req.body);
  // Fails fast (400) on a provider without a key, before anything is saved.
  const { level } = resolveModel(agent.provider, agent.model, agent.level);
  const produced = { provider: agent.provider, model: agent.model, level };

  if (running.has(agent.id)) {
    return reply.code(409).send({ error: `${agent.name} is still answering the previous message.` });
  }
  const controller = new AbortController();
  running.set(agent.id, controller);

  try {
    const blocked = await chatBlocked(agent.id);
    if (blocked) {
      running.delete(agent.id);
      return reply.code(409).send({ error: blocked });
    }
    const [exists] = await db.select({ id: messages.id }).from(messages).where(eq(messages.id, input.id));
    if (exists) {
      running.delete(agent.id);
      return reply.code(409).send({ error: 'A message with this id already exists.' });
    }
    await cancelChatPaused(agent.id);
    const [saved] = await db
      .insert(messages)
      .values({ id: input.id, agentId: agent.id, role: 'user', content: input.text })
      .onConflictDoNothing()
      .returning({ id: messages.id });
    if (!saved) {
      running.delete(agent.id);
      return reply.code(409).send({ error: 'A message with this id already exists.' });
    }
  } catch (err) {
    running.delete(agent.id);
    throw err;
  }

  const assistantId = randomUUID();
  const log = (err: unknown, msg: string) => req.log.error({ err }, msg);

  const stream = createUIMessageStream<ChatUIMessage>({
    onError: errorText,
    execute: async ({ writer }) => {
      try {
        await chatAnswer(agent, { userMessageId: input.id, assistantId, controller, writer, log, produced });
      } finally {
        running.delete(agent.id);
      }
    },
  });

  reply.hijack();
  pipeUIMessageStreamToResponse({ response: reply.raw, stream });
});

/** Stops the agent's answer in progress, if any. The part produced so far is saved. */
app.post<{ Params: { id: string } }>('/api/agents/:id/stop', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  running.get(agent.id)?.abort();
  return reply.code(204).send();
});

// ---------------------------------------------------------------------------
// Memory and compaction (docs/specs/2026-12-22-memory-and-compaction.md)

const fileJson = (f: { path: string; content: string; updatedAt: Date }) => ({ path: f.path, content: f.content, updatedAt: f.updatedAt });

app.get<{ Params: { id: string } }>('/api/agents/:id/memory', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  return { files: (await listFiles(agent.id)).map(fileJson) };
});

const memoryPut = z.object({ path: z.string().min(1).max(500), content: z.string().max(1_000_000) });

/** Creates or replaces a memory file; same path rules and limits as the tool, logged as `user`. */
app.put<{ Params: { id: string } }>('/api/agents/:id/memory', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  const { path, content } = memoryPut.parse(req.body);
  const r = await putFile(agent.id, path, content);
  if ('error' in r) return badRequest(reply, r.error);
  return { file: fileJson(r.file) };
});

app.delete<{ Params: { id: string }; Querystring: { path?: string } }>('/api/agents/:id/memory', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  if (!req.query.path) return badRequest(reply, 'Give the file as ?path=');
  const r = await deleteFile(agent.id, req.query.path);
  if ('error' in r) return reply.code(r.code).send({ error: r.error });
  return reply.code(204).send();
});

/** The memory change log, newest first, 50 at a time (`?offset=`). */
app.get<{ Params: { id: string }; Querystring: { offset?: string } }>('/api/agents/:id/memory/events', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  const offset = z.coerce.number().int().min(0).catch(0).parse(req.query.offset ?? 0);
  const rows = await listEvents(agent.id, offset);
  return rows.map(memoryEventJson);
});

/** The agent's compactions, oldest first. */
app.get<{ Params: { id: string } }>('/api/agents/:id/compactions', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  const rows = await db.select().from(compactions).where(eq(compactions.agentId, agent.id)).orderBy(asc(compactions.createdAt));
  return rows.map((c) => ({ id: c.id, throughCreatedAt: c.throughCreatedAt, summary: c.summary, saved: c.saved, createdAt: c.createdAt, cost: c.cost }));
});

/** Summarize now: keeps the last 4 messages word for word. Holds the agent's one-answer lock. */
app.post<{ Params: { id: string } }>('/api/agents/:id/compact', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  resolveModel(agent.provider, agent.model, agent.level);
  if (running.has(agent.id)) {
    return reply.code(409).send({ error: `${agent.name} is still answering the previous message.` });
  }
  const controller = new AbortController();
  running.set(agent.id, controller);
  try {
    const r = await compact(agent, { mode: 'manual', signal: controller.signal, log: (err, msg) => req.log.error({ err }, msg) });
    if (r.status === 'done') return reply.code(201).send({ compaction: r.compaction });
    if (r.status === 'nothing') return badRequest(reply, 'There is too little conversation to summarize yet.');
    if (r.status === 'stopped') return reply.code(409).send({ error: 'Summarizing was stopped.' });
    return reply.code(502).send({ error: r.error });
  } finally {
    running.delete(agent.id);
  }
});

// ---------------------------------------------------------------------------
// Tasks (docs/specs/2026-12-22-scheduled-tasks.md)

type TaskJson = Task & { running: boolean; lastRun: TaskRun | null };

async function withLastRuns(rows: Task[]): Promise<TaskJson[]> {
  if (!rows.length) return [];
  const ids = rows.map((t) => t.id);
  const last = await db
    .selectDistinctOn([taskRuns.taskId])
    .from(taskRuns)
    .where(inArray(taskRuns.taskId, ids))
    .orderBy(taskRuns.taskId, desc(taskRuns.startedAt));
  const byTask = new Map(last.map((r) => [r.taskId, r]));
  return rows.map((t) => ({ ...t, running: scheduler.isRunning(t.id), lastRun: byTask.get(t.id) ?? null }));
}

async function findTask(id: string): Promise<Task | undefined> {
  if (!z.uuid().safeParse(id).success) return undefined;
  const [task] = await db.select().from(tasks).where(eq(tasks.id, id));
  return task;
}

app.get<{ Params: { id: string } }>('/api/agents/:id/tasks', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  const rows = await db.select().from(tasks).where(eq(tasks.agentId, agent.id)).orderBy(asc(tasks.createdAt));
  const [taskCost, chatCost] = await Promise.all([taskCostToday(agent.id), chatCostToday(agent.id)]);
  return {
    tasks: await withLastRuns(rows),
    taskCostToday: taskCost,
    chatCostToday: chatCost,
    dailyBudgetUsd: agent.dailyBudgetUsd,
    taskSupport: taskSupport(agent.provider, agent.model),
  };
});

const RUNS_PAGE = 20;

/** Runs of a task, newest first, 20 at a time (`?offset=`). */
app.get<{ Params: { id: string }; Querystring: { offset?: string } }>('/api/tasks/:id/runs', async (req, reply) => {
  const task = await findTask(req.params.id);
  if (!task) return reply.code(404).send({ error: 'Task not found' });
  const offset = z.coerce.number().int().min(0).catch(0).parse(req.query.offset ?? 0);
  return db
    .select()
    .from(taskRuns)
    .where(eq(taskRuns.taskId, task.id))
    .orderBy(desc(taskRuns.startedAt), desc(taskRuns.id))
    .limit(RUNS_PAGE)
    .offset(offset);
});

/** What the task's next run is shown from earlier runs, besides its notes (scheduler taskMemory). */
app.get<{ Params: { id: string } }>('/api/tasks/:id/memory', async (req, reply) => {
  const task = await findTask(req.params.id);
  if (!task) return reply.code(404).send({ error: 'Task not found' });
  return taskMemory(task);
});

const taskPatch = z.object({
  status: z.enum(['active', 'paused', 'cancelled']).optional(),
  /** The user's own edit; it doesn't unlock a locked-down task (that is POST /api/tasks/:id/unlock). */
  instructions: z.string().trim().min(1).max(20_000).optional(),
  notes: z.string().max(2_000).optional(),
});

/** Pause, resume or cancel a task from the UI, or edit its instructions or notes. Returns the task. */
app.patch<{ Params: { id: string } }>('/api/tasks/:id', async (req, reply) => {
  const task = await findTask(req.params.id);
  if (!task) return reply.code(404).send({ error: 'Task not found' });
  const { status, instructions, notes } = taskPatch.parse(req.body);
  const finished = task.status === 'done' || task.status === 'failed' || task.status === 'cancelled';
  let patch: Partial<Task> = userEditPatch({ instructions, notes });
  if (status === undefined) {
    // An edit only.
  } else if (status === 'active') {
    if (finished) {
      return reply.code(409).send({ error: `This task is ${task.status}. Only the agent can reactivate it, with a new schedule.` });
    }
    if (task.status === 'paused') {
      patch = { ...patch, status: 'active', nextRunAt: resumeTime(task.schedule, new Date()), consecutiveFailures: 0 };
    }
  } else if (status === 'paused') {
    if (finished) return reply.code(409).send({ error: `This task is ${task.status}; only active tasks can be paused.` });
    if (task.status === 'active') patch = { ...patch, status: 'paused' };
  } else if (task.status !== 'cancelled') {
    patch = { ...patch, status: 'cancelled', nextRunAt: null };
  }
  let updated = task;
  if (Object.keys(patch).length) {
    [updated] = (await db.update(tasks).set({ ...patch, updatedAt: new Date() }).where(eq(tasks.id, task.id)).returning()) as [Task];
    if (status !== undefined && status !== 'active' && patch.status !== undefined) await scheduler.stopTask(task.id);
  }
  const [json] = await withLastRuns([updated]);
  return json;
});

/** Runs the task now. Returns 202 with the started (or budget-skipped) run once it has started. */
/**
 * Unlocks a task that read private data: its runs no longer start locked down, and they see only
 * history from now on (docs/specs/2026-12-23-connectors.md). Returns the task.
 */
app.post<{ Params: { id: string } }>('/api/tasks/:id/unlock', async (req, reply) => {
  const task = await findTask(req.params.id);
  if (!task) return reply.code(404).send({ error: 'Task not found' });
  const updated = await unlockTask(task.id);
  if (!updated) return reply.code(404).send({ error: 'Task not found' });
  const [json] = await withLastRuns([updated]);
  return json;
});

app.post<{ Params: { id: string } }>('/api/tasks/:id/run', async (req, reply) => {
  const task = await findTask(req.params.id);
  if (!task) return reply.code(404).send({ error: 'Task not found' });
  const result = await scheduler.runNow(task.id);
  if (!result.ok) return reply.code(result.code).send({ error: result.error });
  return reply.code(202).send({ run: result.run });
});

/** Stops a run in progress, then removes the task and its runs. */
app.delete<{ Params: { id: string } }>('/api/tasks/:id', async (req, reply) => {
  const task = await findTask(req.params.id);
  if (!task) return reply.code(404).send({ error: 'Task not found' });
  await scheduler.stopTask(task.id);
  await db.delete(tasks).where(eq(tasks.id, task.id));
  return reply.code(204).send();
});

// ---------------------------------------------------------------------------
// Connectors (docs/specs/2026-12-23-connectors.md)

app.get('/api/connectors', async () => connectorList().map((c) => ({ kind: c.kind, name: c.name, description: c.description })));

function findConnector(kind: string) {
  const c = getConnector(kind);
  if (!c) throw new ConnectionApiError(404, `Unknown connector ${kind}.`);
  return c;
}

app.get<{ Params: { id: string } }>('/api/agents/:id/connections', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  return listConnections(agent.id);
});

app.get<{ Params: { id: string; kind: string } }>('/api/agents/:id/connections/:kind/resources', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  return resourcesOf(agent.id, findConnector(req.params.kind));
});

const connectInput = z
  .object({
    settings: z.record(z.string(), z.unknown()).optional(),
    credentials: z.record(z.string(), z.string().max(1_000)).optional(),
  })
  .refine((x) => x.settings || x.credentials, 'Send settings, credentials or both.')
  .refine((x) => !x.settings || JSON.stringify(x.settings).length <= 10_000, 'settings are too large.');

/**
 * Tests the login, then creates or replaces the connection. A missing part (settings or
 * credentials) keeps the stored one. A failed login changes nothing.
 */
app.put<{ Params: { id: string; kind: string } }>('/api/agents/:id/connections/:kind', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  const connector = findConnector(req.params.kind);
  const parsed = connectInput.safeParse(req.body);
  if (!parsed.success) return badRequest(reply, parsed.error.issues[0]?.message ?? 'Invalid body');
  // Changed settings cancel waiting approvals of this connector's tools: approving an old card
  // must not send something other than it showed (docs/specs/2026-12-23-email-connector.md).
  return connect(agent.id, connector, parsed.data, {
    onSettingsChanged: () => cancelPendingForTools(agent.id, Object.keys(connector.risk), SETTINGS_CHANGED_REASON, scheduler.stopPausedRun),
  });
});

app.patch<{ Params: { id: string; kind: string } }>('/api/agents/:id/connections/:kind', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  const connector = findConnector(req.params.kind);
  const { config } = z.object({ config: z.unknown() }).parse(req.body);
  return { connection: await setConfig(agent.id, connector, config) };
});

app.delete<{ Params: { id: string; kind: string } }>('/api/agents/:id/connections/:kind', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  findConnector(req.params.kind);
  await removeConnection(agent.id, req.params.kind);
  return reply.code(204).send();
});

// ---------------------------------------------------------------------------
// The agent's computer (docs/specs/2026-12-23-agent-computers.md)

app.get<{ Params: { id: string } }>('/api/agents/:id/computer', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  return computers.current.state(agent.id);
});

/** The files changed since the workspace was locked, for the Unlock dialog. */
app.get<{ Params: { id: string } }>('/api/agents/:id/computer/locked-files', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  try {
    return await computers.current.lockedFiles(agent.id);
  } catch (err) {
    if (err instanceof ComputerError) throw err;
    return reply.code(502).send({ error: `Couldn't list the files: ${errorText(err)}` });
  }
});

const computerAction = z.object({ action: z.enum(['enable', 'disable', 'restart', 'reset', 'delete-workspace', 'unlock', 'unlock-delete']) });

/** Long actions (enable, restart, reset, delete-workspace) answer 202 with status `creating`; the UI polls. */
app.post<{ Params: { id: string } }>('/api/agents/:id/computer', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  const { action } = computerAction.parse(req.body);
  try {
    const state = await computers.current.act(agent.id, action);
    return reply.code(LONG_ACTIONS.includes(action) ? 202 : 200).send(state);
  } catch (err) {
    if (err instanceof ComputerError) throw err;
    return reply.code(502).send({ error: errorText(err) });
  }
});

// Images shown in chat, and the Files dialog (docs/specs/2026-12-23-workspace-files.md).
fileRoutes(app, findAgent);

// The agent's browser: state, actions, the lease and the VNC proxy (docs/specs/2026-12-23-agent-browser.md).
browserRoutes(app, findAgent);
speechRoutes(app, findAgent);

// ---------------------------------------------------------------------------
// Tool risk and approvals (docs/specs/2026-12-22-tool-risk-and-approvals.md)

app.get('/api/tools', async () => toolList());

app.get<{ Querystring: { status?: string } }>('/api/approvals', async (req, reply) => {
  const which = req.query.status ?? 'pending';
  if (which !== 'pending' && which !== 'recent') return badRequest(reply, 'status must be "pending" or "recent".');
  return listApprovals(which);
});

// Usage (docs/specs/2026-12-23-usage-tracking.md)

/** The Screening view (docs/specs/2026-12-24-screen-untrusted-text-before-the-agent-r.md). */
app.get<{ Params: { id: string }; Querystring: { range?: string; filter?: string } }>('/api/agents/:id/screenings', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  const range = parseRange(req.query.range);
  if (!range) return badRequest(reply, 'range must be "today", "7d" or "30d".');
  const filter = parseFilter(req.query.filter);
  if (!filter) return badRequest(reply, 'filter must be "all", "flagged", "in" or "out".');
  return listScreenings(agent, range, filter, new Date());
});

/** One verdict with the text that was screened (cleared on passes after 30 days). */
app.get<{ Params: { id: string; screeningId: string } }>('/api/agents/:id/screenings/:screeningId', async (req, reply) => {
  if (!z.uuid().safeParse(req.params.id).success || !z.uuid().safeParse(req.params.screeningId).success) {
    return reply.code(404).send({ error: 'Not found' });
  }
  const detail = await screeningDetail(req.params.id, req.params.screeningId);
  return detail ?? reply.code(404).send({ error: 'Not found' });
});

app.get<{ Querystring: { range?: string } }>('/api/usage', async (req, reply) => {
  const range = parseRange(req.query.range);
  if (!range) return badRequest(reply, 'range must be "today", "7d" or "30d".');
  return usageReport(range, new Date());
});

const decisionInput = z.object({ approved: z.boolean(), reason: z.string().max(2_000).optional() });

/** Approve or reject. 202: the answer continues in the background once all its approvals are decided. */
app.post<{ Params: { id: string } }>('/api/approvals/:id', async (req, reply) => {
  const { approved, reason } = decisionInput.parse(req.body);
  const r = await decide(req.params.id, approved, approved ? null : reason);
  if (!r.ok) return reply.code(r.code).send({ error: r.error });
  const [agent] = await db.select({ name: agents.name, icon: agents.icon, hue: agents.hue }).from(agents).where(eq(agents.id, r.approval.agentId));
  const [task] = r.approval.taskId ? await db.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, r.approval.taskId)) : [];
  return reply
    .code(202)
    .send({ approval: approvalJson(r.approval, agent?.name ?? '', task?.title ?? null, { icon: agent?.icon ?? null, hue: agent?.hue ?? null }) });
});

// ---------------------------------------------------------------------------
// Web Push

app.get('/api/push/key', async () => ({ publicKey: await pushPublicKey() }));

const subscriptionInput = z.object({
  endpoint: z.url({ protocol: /^https$/ }).max(2_000),
  expirationTime: z.number().nullable().optional(),
  keys: z.object({ p256dh: z.string().min(1).max(500), auth: z.string().min(1).max(500) }),
});

app.post('/api/push/subscribe', async (req, reply) => {
  const sub = subscriptionInput.parse(req.body);
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  await saveSubscription(sub, origin);
  return reply.code(201).send({ ok: true });
});

app.delete('/api/push/subscribe', async (req, reply) => {
  const { endpoint } = z.object({ endpoint: z.string().min(1).max(2_000) }).parse(req.body);
  await deleteSubscription(endpoint);
  return reply.code(204).send();
});

const port = Number(process.env.PORT ?? 3000);
// Docker needs 0.0.0.0; the dev script sets HOST=127.0.0.1 so only Vite can reach it.
await app.listen({ port, host: process.env.HOST ?? '0.0.0.0' });
await scheduler.start();
// Starts the containers of agents whose computer is on; in the background, never throws.
void computers.current.startAll().catch((err) => appLog(err, 'starting agent computers failed'));
// And their browsers, connecting Playwright once each is up.
// Then browser and screening on, once, for agents that don't have the defaults yet
// (docs/specs/2026-12-24-safe-zone-for-screened-agents.md).
void browsers.current
  .startAll()
  .catch((err) => appLog(err, 'starting agent browsers failed'))
  .then(() => applyZoneDefaultsAll(appLog))
  .catch((err) => appLog(err, 'applying the browser and screening defaults failed'));

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info(`${signal}: stopping`);
  chatShutdown.stopping = true;
  for (const c of running.values()) c.abort();
  await scheduler.stop();
  await Promise.race([settleResumes(), new Promise((r) => setTimeout(r, 5_000).unref())]);
  // Disconnects Playwright; the browsers keep running.
  await browsers.current.disconnectAll().catch(() => {});
  await app.close();
  process.exit(0);
}
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
