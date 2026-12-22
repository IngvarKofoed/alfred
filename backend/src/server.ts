import { randomUUID } from 'node:crypto';
import { type ModelMessage, streamText } from 'ai';
import { asc, eq } from 'drizzle-orm';
import Fastify, { type FastifyReply } from 'fastify';
import { z } from 'zod';
import { db } from './db/client.js';
import { agents, messages, type Agent } from './db/schema.js';
import { availableProviders, ModelSelectionError, resolveModel } from './llm.js';

const app = Fastify({ logger: true });

const agentInput = z.object({
  name: z.string().trim().min(1).max(100),
  instructions: z.string().max(50_000).default(''),
  provider: z.string().min(1),
  model: z.string().min(1),
  level: z.string().min(1).default('default'),
});

/** Like agentInput, but without defaults: a field left out of a PATCH must stay unchanged. */
const agentPatch = agentInput.extend({ instructions: z.string().max(50_000), level: z.string().min(1) }).partial();

/** Generations in progress, by agent id. One at a time per agent keeps the history in order. */
const running = new Map<string, AbortController>();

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

app.get('/api/agents', async () => db.select().from(agents).orderBy(asc(agents.createdAt)));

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
  await db.delete(agents).where(eq(agents.id, agent.id));
  return reply.code(204).send();
});

app.get<{ Params: { id: string } }>('/api/agents/:id/messages', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  return db
    .select()
    .from(messages)
    .where(eq(messages.agentId, agent.id))
    .orderBy(asc(messages.createdAt), asc(messages.id));
});

/**
 * Sends one user message to the agent and streams the answer as an AI SDK UI message stream.
 * The client sends only the new message; the full history is loaded from the database.
 */
app.post<{ Params: { id: string } }>('/api/agents/:id/chat', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  const input = chatInput.parse(req.body);
  const { model, reasoning, level } = resolveModel(agent.provider, agent.model, agent.level);

  if (running.has(agent.id)) {
    return reply.code(409).send({ error: `${agent.name} is still answering the previous message.` });
  }
  const controller = new AbortController();
  running.set(agent.id, controller);

  let modelMessages: ModelMessage[];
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
    // Failed answers with no content are left out.
    modelMessages = history
      .filter((m) => m.content.length > 0)
      .map((m) => ({ role: m.role, content: m.content }));
  } catch (err) {
    running.delete(agent.id);
    throw err;
  }

  const assistantId = randomUUID();
  const produced = { provider: agent.provider, model: agent.model, level };

  // Collected while streaming, so a failed or stopped answer keeps what was produced.
  const answer = {
    text: '',
    reasoning: '',
    inputTokens: null as number | null,
    outputTokens: null as number | null,
    error: null as string | null,
    stopped: false,
  };

  const result = streamText({
    model,
    system: agent.instructions.trim() || undefined,
    messages: modelMessages,
    reasoning,
    abortSignal: controller.signal,
    onChunk: ({ chunk }) => {
      if (chunk.type === 'text-delta') answer.text += chunk.text;
      else if (chunk.type === 'reasoning-delta') answer.reasoning += chunk.text;
    },
    onFinish: ({ text, reasoningText, totalUsage }) => {
      answer.text = text;
      answer.reasoning = reasoningText ?? answer.reasoning;
      answer.inputTokens = totalUsage.inputTokens ?? null;
      answer.outputTokens = totalUsage.outputTokens ?? null;
    },
    onError: ({ error }) => {
      req.log.error({ err: error }, 'generation failed');
      answer.error ??= errorText(error);
    },
    onAbort: () => {
      answer.stopped = true;
    },
  });

  // Finish generating and saving the answer even if the browser disconnects.
  // The answer is saved once, after the stream has ended, however it ended.
  void (async () => {
    try {
      await result.consumeStream();
      if (!answer.text && !answer.error) answer.error = answer.stopped ? 'Stopped.' : 'No answer was produced.';
      await db.insert(messages).values({
        id: assistantId,
        agentId: agent.id,
        role: 'assistant',
        content: answer.text,
        reasoning: answer.reasoning || null,
        ...produced,
        inputTokens: answer.inputTokens,
        outputTokens: answer.outputTokens,
        error: answer.error,
      });
    } catch (err) {
      req.log.error({ err }, 'saving the answer failed');
    } finally {
      running.delete(agent.id);
    }
  })();

  reply.hijack();
  result.pipeUIMessageStreamToResponse(reply.raw, {
    generateMessageId: () => assistantId,
    sendReasoning: true,
    messageMetadata: ({ part }) => {
      if (part.type === 'start') return produced;
      if (part.type === 'finish') {
        return { ...produced, inputTokens: part.totalUsage.inputTokens, outputTokens: part.totalUsage.outputTokens };
      }
      return undefined;
    },
    onError: errorText,
  });
});

/** Stops the agent's answer in progress, if any. The part produced so far is saved. */
app.post<{ Params: { id: string } }>('/api/agents/:id/stop', async (req, reply) => {
  const agent = await findAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: 'Agent not found' });
  running.get(agent.id)?.abort();
  return reply.code(204).send();
});

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const port = Number(process.env.PORT ?? 3000);
// Docker needs 0.0.0.0; the dev script sets HOST=127.0.0.1 so only Vite can reach it.
await app.listen({ port, host: process.env.HOST ?? '0.0.0.0' });
