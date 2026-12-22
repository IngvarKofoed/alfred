import { randomUUID } from 'node:crypto';
import { createUIMessageStream, type ModelMessage, pipeUIMessageStreamToResponse, type UIMessage, type UIMessageStreamWriter } from 'ai';
import { and, asc, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import Fastify, { type FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Activity, ChatDataTypes, StoredPart } from './activity.js';
import { activeHistory, chooseCutoff, compact, type CompactResult, latestCompaction, needsCompaction, taskTitles } from './compaction.js';
import { chatCostToday, taskCostToday } from './cost.js';
import { db } from './db/client.js';
import { agents, compactions, messages, type Agent, type Task, type TaskRun, taskRuns, tasks } from './db/schema.js';
import { isNotice, toModelMessages } from './history.js';
import { historyTools } from './historySearch.js';
import { deleteFile, ensureMemoryFile, listEvents, listFiles, memoryPrompt, memoryTool, putFile, WEB_WRITE_BLOCK } from './memory.js';
import { availableProviders, contextWindowFor, ModelSelectionError, resolveModel, taskSupport } from './llm.js';
import { deleteSubscription, pushPublicKey, saveSubscription } from './notify.js';
import { answerError, errorText, mergeTools, runAnswer } from './runner.js';
import { resumeTime } from './schedule.js';
import { createScheduler } from './scheduler.js';
import { chatTaskTools, openTasks, tasksPrompt } from './taskTools.js';
import { canMixTools, toolsFor } from './tools.js';

const app = Fastify({ logger: true });

const scheduler = createScheduler({ log: (err, msg) => app.log.error({ err }, msg) });

const agentInput = z.object({
  name: z.string().trim().min(1).max(100),
  instructions: z.string().max(50_000).default(''),
  provider: z.string().min(1),
  model: z.string().min(1),
  level: z.string().min(1).default('default'),
  webAccess: z.boolean().default(true),
  dailyBudgetUsd: z.coerce.number().min(0).max(1000).default(10),
});

/** Like agentInput, but without defaults: a field left out of a PATCH must stay unchanged. */
const agentPatch = agentInput
  .extend({
    instructions: z.string().max(50_000),
    level: z.string().min(1),
    webAccess: z.boolean(),
    dailyBudgetUsd: z.coerce.number().min(0).max(1000),
  })
  .partial();

/** Generations in progress, by agent id. One at a time per agent keeps the history in order. */
const running = new Map<string, AbortController>();

type ChatUIMessage = UIMessage<Record<string, unknown>, ChatDataTypes>;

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
  if (err instanceof ModelSelectionError) return badRequest(reply, err.message);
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
    .select({ ...getTableColumns(agents), lastMessageAt })
    .from(agents)
    .orderBy(asc(agents.createdAt));
  // A raw subquery comes back as a string; send ISO like the other timestamps.
  return rows.map((r) => ({ ...r, lastMessageAt: r.lastMessageAt ? new Date(r.lastMessageAt).toISOString() : null }));
});

app.post('/api/agents', async (req, reply) => {
  const input = agentInput.parse(req.body);
  const level = checkSelection(input.provider, input.model, input.level);
  const [agent] = await db.insert(agents).values({ ...input, level }).returning();
  await ensureMemoryFile(agent!.id);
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
  const [updated] = await db
    .update(agents)
    .set({ ...patch, level, updatedAt: new Date() })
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

/** Whether the agent's model gets the memory and search_history tools (not when it can't mix tools). */
function hasMemoryTools(agent: Pick<Agent, 'provider' | 'model'>): boolean {
  return canMixTools(agent.provider, agent.model);
}

/** The chat system prompt after the preamble and instructions: memory, then tasks. */
async function chatSystem(agent: Agent): Promise<string> {
  return [
    await memoryPrompt(agent.id, hasMemoryTools(agent) ? 'write' : 'none'),
    tasksPrompt(await openTasks(agent.id), taskSupport(agent.provider, agent.model)),
  ].join('\n\n');
}

/**
 * Sends one user message to the agent and streams the answer as an AI SDK UI message stream.
 * The client sends only the new message; the history is loaded from the database. When the
 * prompt would pass the compaction trigger, the conversation is compacted first, shown as a
 * `compact` activity row before the answer (docs/specs/2026-12-22-memory-and-compaction.md).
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

  const save = async (values: Partial<typeof messages.$inferInsert>) => {
    try {
      await db.insert(messages).values({ id: assistantId, agentId: agent.id, role: 'assistant', content: '', ...produced, ...values });
    } catch (err) {
      log(err, 'saving the answer failed');
    }
  };

  const answer = async (writer: UIMessageStreamWriter<ChatUIMessage>) => {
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
        r = await compact(agent, { mode: 'auto', signal: controller.signal, pendingId: input.id, messageId: assistantId, log });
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
    const support = taskSupport(agent.provider, agent.model);
    const untrusted = { seen: false };
    const tools = mergeTools(
      toolsFor(agent),
      support.ok ? chatTaskTools(agent, { stopRun: (id) => void scheduler.stopTask(id) }) : undefined,
      hasMemoryTools(agent)
        ? memoryTool(agent.id, {
            source: 'chat',
            messageId: assistantId,
            writeBlock: () => (untrusted.seen ? WEB_WRITE_BLOCK : undefined),
          })
        : undefined,
      hasMemoryTools(agent) ? historyTools(agent.id) : undefined,
    );

    const { result, outcome } = runAnswer({
      agent,
      system,
      messages: modelMessages,
      tools,
      signal: controller.signal,
      untrusted,
      onPart: (part) => writer.write({ ...part }),
      log,
    });
    let streamError: string | null = null;
    const [, o] = await Promise.all([
      (async () => {
        try {
          for await (const chunk of result.toUIMessageStream<ChatUIMessage>({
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
      outcome,
    ]);
    const error = answerError({ ...o, error: o.error ?? streamError });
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
      parts: [...prefix, ...o.parts],
      sources: o.sources.length ? o.sources : null,
      inputTokens: o.inputTokens ?? null,
      outputTokens: o.outputTokens ?? null,
      contextTokens: error ? null : (o.contextTokens ?? null),
      cost: o.cost === null && compactCost === null ? null : Math.round(((o.cost ?? 0) + (compactCost ?? 0)) * 1_000_000) / 1_000_000,
      error,
    });
  };

  const stream = createUIMessageStream<ChatUIMessage>({
    onError: errorText,
    execute: async ({ writer }) => {
      try {
        await answer(writer);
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
  return rows.map((e) => ({
    id: e.id,
    path: e.path,
    ...(e.newPath ? { newPath: e.newPath } : {}),
    action: e.action,
    before: e.before,
    after: e.after,
    source: e.source,
    messageId: e.messageId,
    createdAt: e.createdAt,
  }));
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

const taskPatch = z.object({ status: z.enum(['active', 'paused', 'cancelled']) });

/** Pause, resume or cancel a task from the UI. Returns the task. */
app.patch<{ Params: { id: string } }>('/api/tasks/:id', async (req, reply) => {
  const task = await findTask(req.params.id);
  if (!task) return reply.code(404).send({ error: 'Task not found' });
  const { status } = taskPatch.parse(req.body);
  const finished = task.status === 'done' || task.status === 'failed' || task.status === 'cancelled';
  let patch: Partial<Task> = {};
  if (status === 'active') {
    if (finished) {
      return reply.code(409).send({ error: `This task is ${task.status}. Only the agent can reactivate it, with a new schedule.` });
    }
    if (task.status === 'paused') {
      patch = { status: 'active', nextRunAt: resumeTime(task.schedule, new Date()), consecutiveFailures: 0 };
    }
  } else if (status === 'paused') {
    if (finished) return reply.code(409).send({ error: `This task is ${task.status}; only active tasks can be paused.` });
    if (task.status === 'active') patch = { status: 'paused' };
  } else if (task.status !== 'cancelled') {
    patch = { status: 'cancelled', nextRunAt: null };
  }
  let updated = task;
  if (Object.keys(patch).length) {
    [updated] = (await db.update(tasks).set({ ...patch, updatedAt: new Date() }).where(eq(tasks.id, task.id)).returning()) as [Task];
    if (status !== 'active') await scheduler.stopTask(task.id);
  }
  const [json] = await withLastRuns([updated]);
  return json;
});

/** Runs the task now. Returns 202 with the started (or budget-skipped) run once it has started. */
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

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info(`${signal}: stopping`);
  for (const c of running.values()) c.abort();
  await scheduler.stop();
  await app.close();
  process.exit(0);
}
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
