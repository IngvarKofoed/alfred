import { randomUUID } from 'node:crypto';
import { createUIMessageStream, type ModelMessage, pipeUIMessageStreamToResponse, type UIMessage, type UIMessageStreamWriter } from 'ai';
import { and, asc, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import Fastify, { type FastifyReply } from 'fastify';
import { z } from 'zod';
import type { ChatDataTypes } from './activity.js';
import { chatCostToday, taskCostToday } from './cost.js';
import { db } from './db/client.js';
import { agents, messages, type Agent, type Task, type TaskRun, taskRuns, tasks } from './db/schema.js';
import { isNotice, toModelMessages } from './history.js';
import { availableProviders, ModelSelectionError, resolveModel, taskSupport } from './llm.js';
import { deleteSubscription, pushPublicKey, saveSubscription } from './notify.js';
import { answerError, errorText, mergeTools, runAnswer } from './runner.js';
import { resumeTime } from './schedule.js';
import { createScheduler } from './scheduler.js';
import { chatTaskTools, openTasks, tasksPrompt } from './taskTools.js';
import { toolsFor } from './tools.js';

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

/** Titles of the agent's tasks, for the `[From task …]` labels in the model's history. */
async function taskTitles(agentId: string): Promise<Map<string, string>> {
  const rows = await db.select({ id: tasks.id, title: tasks.title }).from(tasks).where(eq(tasks.agentId, agentId));
  return new Map(rows.map((r) => [r.id, r.title]));
}

/**
 * Sends one user message to the agent and streams the answer as an AI SDK UI message stream.
 * The client sends only the new message; the full history is loaded from the database.
 */
app.post<{ Params: { id: string } }>('/api/agents/:id/chat', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  const input = chatInput.parse(req.body);
  // Fails fast (400) on a provider without a key, before anything is saved.
  resolveModel(agent.provider, agent.model, agent.level);

  if (running.has(agent.id)) {
    return reply.code(409).send({ error: `${agent.name} is still answering the previous message.` });
  }
  const controller = new AbortController();
  running.set(agent.id, controller);

  let modelMessages: ModelMessage[];
  let system: string;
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

    const history = await db
      .select()
      .from(messages)
      .where(eq(messages.agentId, agent.id))
      .orderBy(asc(messages.createdAt), asc(messages.id));

    // The MVP sends the whole conversation every turn (no compaction; see docs/MVP.md).
    modelMessages = toModelMessages(history, await taskTitles(agent.id));
    system = tasksPrompt(await openTasks(agent.id), taskSupport(agent.provider, agent.model));
  } catch (err) {
    running.delete(agent.id);
    throw err;
  }

  const assistantId = randomUUID();
  const support = taskSupport(agent.provider, agent.model);
  const tools = mergeTools(
    toolsFor(agent),
    support.ok ? chatTaskTools(agent, { stopRun: (id) => void scheduler.stopTask(id) }) : undefined,
  );

  const answer = async (writer: UIMessageStreamWriter<ChatUIMessage>) => {
    const { result, produced, outcome } = runAnswer({
      agent,
      system,
      messages: modelMessages,
      tools,
      signal: controller.signal,
      onPart: (part) => writer.write({ ...part }),
      log: (err, msg) => req.log.error({ err }, msg),
    });
    let streamError: string | null = null;
    const [, o] = await Promise.all([
      (async () => {
        try {
          for await (const chunk of result.toUIMessageStream<ChatUIMessage>({
            generateMessageId: () => assistantId,
            sendReasoning: true,
            sendSources: false, // the backend sends its own, filtered list at the end
            sendFinish: false,
            messageMetadata: ({ part }) => (part.type === 'start' ? produced : undefined),
            onError: errorText,
          })) {
            writer.write(chunk);
          }
        } catch (err) {
          req.log.error({ err }, 'generation failed');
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

    try {
      await db.insert(messages).values({
        id: assistantId,
        agentId: agent.id,
        role: 'assistant',
        content: o.text,
        reasoning: o.reasoning || null,
        parts: o.parts,
        sources: o.sources.length ? o.sources : null,
        ...produced,
        inputTokens: o.inputTokens ?? null,
        outputTokens: o.outputTokens ?? null,
        cost: o.cost,
        error,
      });
    } catch (err) {
      req.log.error({ err }, 'saving the answer failed');
    }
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

app.get('/api/push/key', async (_req, reply) => {
  const publicKey = pushPublicKey();
  return publicKey ? { publicKey } : reply.code(404).send({ error: 'Push notifications are not configured.' });
});

const subscriptionInput = z.object({
  endpoint: z.url({ protocol: /^https$/ }).max(2_000),
  expirationTime: z.number().nullable().optional(),
  keys: z.object({ p256dh: z.string().min(1).max(500), auth: z.string().min(1).max(500) }),
});

app.post('/api/push/subscribe', async (req, reply) => {
  const sub = subscriptionInput.parse(req.body);
  await saveSubscription(sub);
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
