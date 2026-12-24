/**
 * Tool risk levels and approvals (docs/specs/2026-12-22-tool-risk-and-approvals.md) against an
 * in-memory PGlite database, with a scripted mock model: no real model is called.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

process.env.PGLITE_DIR = 'memory://';
delete process.env.DATABASE_URL;
process.env.ANTHROPIC_API_KEY = 'test-key-never-used';
const dir = mkdtempSync(join(tmpdir(), 'alfred-test-'));
const modelsFile = join(dir, 'models.json');
writeFileSync(
  modelsFile,
  JSON.stringify({
    anthropic: {
      name: 'Anthropic',
      models: [
        { id: 'priced', name: 'Priced', price: { input: 1, output: 5 }, contextWindow: 1_000_000 },
        { id: 'other', name: 'Other', price: { input: 1, output: 5 }, contextWindow: 1_000_000 },
      ],
    },
  }),
);
process.env.MODELS_FILE = modelsFile;

const { MockLanguageModelV4, simulateReadableStream } = await import('ai/test');
const { db } = await import('./db/client.js');
const { agents, approvals, messages, memoryFiles, pausedAnswers, taskRuns, tasks } = await import('./db/schema.js');
const ap = await import('./approvals.js');
const chat = await import('./chat.js');
const { createScheduler } = await import('./scheduler.js');
const { modelOverride } = await import('./llm.js');
const risk = await import('./risk.js');
const { MAX_STEPS, runAnswer } = await import('./runner.js');
const { memoryTool } = await import('./memory.js');
const { and, asc, eq } = await import('drizzle-orm');
type Agent = import('./db/schema.js').Agent;

// ---------------------------------------------------------------------------
// The scripted model

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};
const finish = (unified: 'tool-calls' | 'stop') => ({ type: 'finish' as const, finishReason: { unified, raw: undefined }, usage });
const say = (text: string) => [{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: text }, { type: 'text-end', id: 't' }, finish('stop')];
let callN = 0;
const callTool = (toolName: string, input: object) => ({ type: 'tool-call' as const, toolCallId: `call-${++callN}`, toolName, input: JSON.stringify(input) });
const calling = (...c: ReturnType<typeof callTool>[]) => [...c, finish('tool-calls')];
const taskInput = (title: string) => ({
  title,
  instructions: 'Check the news.',
  schedule: { type: 'once', at: '2099-01-01T10:00' },
  scheduleText: 'on 1 January 2099 at 10:00',
});

type Call = { modelId: string; prompt: unknown[]; tools?: unknown[]; toolChoice?: { type: string } };
let calls: Call[] = [];
let queue: unknown[][] = [];
modelOverride.fn = (_provider, modelId) =>
  new MockLanguageModelV4({
    doStream: async (opts: { prompt: unknown[]; tools?: unknown[]; toolChoice?: { type: string } }) => {
      calls.push({ modelId, prompt: opts.prompt, tools: opts.tools, toolChoice: opts.toolChoice });
      return { stream: simulateReadableStream({ chunks: (queue.shift() ?? say('(no script)')) as never[] }) };
    },
  }) as never;

beforeEach(() => {
  calls = [];
  queue = [];
});
after(() => {
  modelOverride.fn = undefined;
});

// ---------------------------------------------------------------------------
// Helpers

async function makeAgent(extra: Partial<Agent> = {}) {
  const [a] = await db
    .insert(agents)
    .values({ name: 'Ada', provider: 'anthropic', model: 'priced', webAccess: false, instructions: 'Be brief.', toolRisk: { create_task: 'consequential' }, ...extra })
    .returning();
  return a!;
}

/** Sends a chat message and runs the answer, like POST /api/agents/:id/chat. Returns the answer id. */
async function send(agent: Agent, text: string): Promise<string> {
  const userId = crypto.randomUUID();
  await ap.cancelChatPaused(agent.id);
  await db.insert(messages).values({ id: userId, agentId: agent.id, role: 'user', content: text });
  const assistantId = crypto.randomUUID();
  const chunks: unknown[] = [];
  chat.running.set(agent.id, new AbortController());
  try {
    await chat.chatAnswer(agent, {
      userMessageId: userId,
      assistantId,
      controller: new AbortController(),
      writer: { write: (c) => chunks.push(c) },
      log: () => {},
      produced: { provider: agent.provider, model: agent.model, level: 'default' },
    });
  } finally {
    chat.running.delete(agent.id);
  }
  return assistantId;
}

const message = async (id: string) => (await db.select().from(messages).where(eq(messages.id, id)))[0]!;
const approvalsOf = (messageId: string) => db.select().from(approvals).where(eq(approvals.messageId, messageId)).orderBy(asc(approvals.createdAt), asc(approvals.toolCallId));
const tasksOf = (agentId: string) => db.select().from(tasks).where(eq(tasks.agentId, agentId));
const approvalParts = (parts: unknown) => ((parts ?? []) as { type: string; data: { status: string; reason?: string | null; summary: string } }[]).filter((p) => p.type === 'data-approval');
const promptText = (c: Call | undefined) => JSON.stringify(c?.prompt ?? []);

async function until(cond: () => Promise<boolean>, what: string) {
  for (let i = 0; i < 400; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

// ---------------------------------------------------------------------------

describe('risk registry', () => {
  const agent = { toolRisk: {} as Record<string, 'read' | 'write-local' | 'consequential'> };

  test('levels per tool and per action; unknown tools are consequential', () => {
    assert.equal(risk.effectiveRisk(agent, 'fetch_page', {}), 'read');
    assert.equal(risk.effectiveRisk(agent, 'memory', { command: 'view', path: '/memories' }), 'read');
    assert.equal(risk.effectiveRisk(agent, 'memory', { command: 'create', path: '/memories/a.md' }), 'write-local');
    assert.equal(risk.effectiveRisk(agent, 'create_task', {}), 'write-local');
    assert.equal(risk.effectiveRisk(agent, 'send_email', {}), 'consequential');
    assert.equal(risk.effectiveRisk(agent, 'web_search', {}), 'read');
  });

  test('overrides only make a level stricter', () => {
    assert.equal(risk.effectiveRisk({ toolRisk: { create_task: 'consequential' } }, 'create_task', {}), 'consequential');
    // A stored override below the call's level never lowers it.
    assert.equal(risk.effectiveRisk({ toolRisk: { memory: 'read' } }, 'memory', { command: 'delete' }), 'write-local');
    assert.equal(risk.effectiveRisk({ toolRisk: { memory: 'consequential' } }, 'memory', { command: 'view' }), 'consequential');
  });

  test('checkToolRisk refuses lower levels, unknown and provider tools', () => {
    assert.equal(risk.checkToolRisk({ create_task: 'consequential', fetch_page: 'read' }), undefined);
    assert.match(risk.checkToolRisk({ create_task: 'read' })!, /can't be lowered/);
    assert.match(risk.checkToolRisk({ send_email: 'consequential' })!, /Unknown tool/);
    assert.match(risk.checkToolRisk({ web_search: 'consequential' })!, /run by the provider/);
    assert.match(risk.checkToolRisk({ fetch_page: 'high' })!, /isn't a risk level/);
  });

  test('tool list and summaries', () => {
    const list = risk.toolList();
    assert.deepEqual(list.find((t) => t.name === 'create_task'), { name: 'create_task', level: 'write-local', description: 'Creates a scheduled task.', gateable: true });
    assert.equal(list.find((t) => t.name === 'url_context')?.gateable, false);
    assert.equal(risk.summarize('create_task', taskInput('Morning news')), 'Create task "Morning news" — on 1 January 2099 at 10:00');
  });
});

describe('chat approvals', () => {
  test('pauses on a gated call, then continues in the same message on approve; the call runs once', async () => {
    const agent = await makeAgent();
    queue = [calling(callTool('create_task', taskInput('News')))];
    const id = await send(agent, 'Make me a task');
    let m = await message(id);
    assert.equal(m.status, 'awaiting_approval');
    const [a] = await approvalsOf(id);
    assert.equal(a!.status, 'pending');
    assert.equal(a!.summary, 'Create task "News" — on 1 January 2099 at 10:00');
    assert.deepEqual(approvalParts(m.parts).map((p) => p.data.status), ['pending']);
    assert.equal((await tasksOf(agent.id)).length, 0);
    assert.equal((await ap.listApprovals('pending')).filter((x) => x.agentId === agent.id).length, 1);

    queue = [say('Done, I created it.')];
    const r = await ap.decide(a!.id, true);
    assert.ok(r.ok);
    assert.equal((await message(id)).status, 'resuming');
    await ap.settleResumes();

    m = await message(id);
    assert.equal(m.status, 'done');
    assert.equal(m.error, null);
    assert.match(m.content, /Done, I created it\./);
    assert.equal((await tasksOf(agent.id)).length, 1);
    assert.deepEqual(approvalParts(m.parts).map((p) => p.data.status), ['done']);
    assert.equal((await approvalsOf(id))[0]!.status, 'done');
    assert.equal(await db.$count(pausedAnswers, eq(pausedAnswers.agentId, agent.id)), 0);
    // The second model call saw the tool's result; usage of both segments is summed.
    assert.match(promptText(calls[1]), /tool-result/);
    assert.equal(m.inputTokens, 20);
    // Deciding again is a conflict.
    const again = await ap.decide(a!.id, false);
    assert.deepEqual(again, { ok: false, code: 409, error: 'This approval was already done.' });
    assert.deepEqual(await ap.decide('nope', true), { ok: false, code: 404, error: 'Approval not found' });
  });

  test('reject with a reason: the call does not run and the model gets execution-denied', async () => {
    const agent = await makeAgent();
    queue = [calling(callTool('create_task', taskInput('News')))];
    const id = await send(agent, 'Make me a task');
    const [a] = await approvalsOf(id);
    queue = [say('OK, I will not.')];
    await ap.decide(a!.id, false, 'not now');
    await ap.settleResumes();
    assert.equal((await tasksOf(agent.id)).length, 0);
    assert.match(promptText(calls[1]), /execution-denied/);
    assert.match(promptText(calls[1]), /not now/);
    const m = await message(id);
    assert.equal(m.status, 'done');
    assert.deepEqual(approvalParts(m.parts).map((p) => [p.data.status, p.data.reason]), [['rejected', 'not now']]);
  });

  test('several approvals in one step: continues only when all are decided', async () => {
    const agent = await makeAgent();
    queue = [calling(callTool('create_task', taskInput('A')), callTool('create_task', taskInput('B')))];
    const id = await send(agent, 'Two tasks');
    const [a, b] = await approvalsOf(id);
    queue = [say('Both done.')];
    await ap.decide(a!.id, true);
    await ap.settleResumes();
    assert.equal((await message(id)).status, 'awaiting_approval');
    assert.equal(calls.length, 1);
    await ap.decide(b!.id, true);
    await ap.settleResumes();
    assert.equal((await message(id)).status, 'done');
    assert.equal((await tasksOf(agent.id)).length, 2);
  });

  test('pauses again on a later step; the step cap counts the steps before a pause', async () => {
    const agent = await makeAgent();
    queue = [calling(callTool('create_task', taskInput('A')))];
    const id = await send(agent, 'Tasks');
    const [paused] = await db.select().from(pausedAnswers).where(eq(pausedAnswers.messageId, id));
    queue = [calling(callTool('create_task', taskInput('B')))];
    await ap.decide((await approvalsOf(id))[0]!.id, true);
    await ap.settleResumes();
    let m = await message(id);
    assert.equal(m.status, 'awaiting_approval');
    const [again] = await db.select().from(pausedAnswers).where(eq(pausedAnswers.messageId, id));
    assert.equal(again!.id, paused!.id);
    assert.equal(again!.steps, 2);
    const list = await approvalsOf(id);
    assert.deepEqual(list.map((x) => x.status).sort(), ['done', 'pending']);
    assert.deepEqual(approvalParts(m.parts).map((p) => p.data.status), ['done', 'pending']);

    // Pretend the answer already used all but one step: the continuation may not use tools.
    await db.update(pausedAnswers).set({ steps: MAX_STEPS - 1 }).where(eq(pausedAnswers.id, paused!.id));
    queue = [say('Finished.')];
    await ap.decide(list.find((x) => x.status === 'pending')!.id, true);
    await ap.settleResumes();
    m = await message(id);
    assert.equal(m.status, 'done');
    assert.equal(calls.at(-1)!.toolChoice?.type, 'none');
    assert.equal((await tasksOf(agent.id)).length, 2);
  });

  test('a new chat message cancels pending and approved-not-run approvals, with a note for the model', async () => {
    const agent = await makeAgent();
    queue = [calling(callTool('create_task', taskInput('A')), callTool('create_task', taskInput('B')))];
    const id = await send(agent, 'Two tasks');
    const [a] = await approvalsOf(id);
    await ap.decide(a!.id, true);
    queue = [say('Hello.')];
    await send(agent, 'Never mind');
    const m = await message(id);
    assert.equal(m.status, 'done');
    assert.deepEqual((await approvalsOf(id)).map((x) => [x.status, x.reason]), [
      ['cancelled', 'the user sent a new message'],
      ['cancelled', 'the user sent a new message'],
    ]);
    assert.match(m.content, /\[The tool call create_task was cancelled while waiting for approval and did not run\.\]/);
    assert.equal((await tasksOf(agent.id)).length, 0);
    assert.equal(await db.$count(pausedAnswers, eq(pausedAnswers.agentId, agent.id)), 0);
    // The next answer's prompt carries the note.
    assert.match(promptText(calls.at(-1)), /was cancelled while waiting for approval/);
  });

  test('a message after the last decision, before the answer continued, is refused', async () => {
    const agent = await makeAgent();
    queue = [calling(callTool('create_task', taskInput('A')))];
    const id = await send(agent, 'Task');
    // An answer is running (e.g. Summarize now): the continuation waits for the lock.
    chat.running.set(agent.id, new AbortController());
    queue = [say('Done.')];
    await ap.decide((await approvalsOf(id))[0]!.id, true);
    assert.match((await ap.chatBlocked(agent.id))!, /continuing after your approval/);
    chat.running.delete(agent.id);
    await ap.settleResumes();
    assert.equal(await ap.chatBlocked(agent.id), undefined);
    assert.equal((await message(id)).status, 'done');
    assert.equal((await tasksOf(agent.id)).length, 1);
  });

  test('pending approvals expire after 24 hours, as rejected', async () => {
    const agent = await makeAgent();
    queue = [calling(callTool('create_task', taskInput('A')))];
    const id = await send(agent, 'Task');
    const [a] = await approvalsOf(id);
    assert.equal(await ap.expireApprovals(new Date(a!.createdAt.getTime() + 23 * 3_600_000)), 0);
    queue = [say('It expired.')];
    assert.equal(await ap.expireApprovals(new Date(a!.createdAt.getTime() + 25 * 3_600_000)), 1);
    await ap.settleResumes();
    assert.equal((await approvalsOf(id))[0]!.status, 'expired');
    assert.match(promptText(calls.at(-1)), /no answer within 24 hours/);
    assert.equal((await tasksOf(agent.id)).length, 0);
  });

  test('a resume uses the snapshot, even after the agent changed model and instructions', async () => {
    const agent = await makeAgent();
    queue = [calling(callTool('create_task', taskInput('A')))];
    const id = await send(agent, 'Task');
    await db.update(agents).set({ model: 'other', instructions: 'Be verbose.' }).where(eq(agents.id, agent.id));
    queue = [say('Done.')];
    await ap.decide((await approvalsOf(id))[0]!.id, true);
    await ap.settleResumes();
    assert.equal(calls.at(-1)!.modelId, 'priced');
    assert.match(promptText(calls.at(-1)), /Be brief\./);
    assert.doesNotMatch(promptText(calls.at(-1)), /Be verbose\./);
  });

  test('a missing provider key fails the answer clearly', async () => {
    const agent = await makeAgent();
    queue = [calling(callTool('create_task', taskInput('A')))];
    const id = await send(agent, 'Task');
    const key = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      await ap.decide((await approvalsOf(id))[0]!.id, true);
      await ap.settleResumes();
    } finally {
      process.env.ANTHROPIC_API_KEY = key;
    }
    const m = await message(id);
    assert.equal(m.error, "Can't continue: no API key for anthropic");
    assert.equal(m.status, 'done');
    assert.equal((await approvalsOf(id))[0]!.status, 'cancelled');
    assert.equal((await tasksOf(agent.id)).length, 0);
  });

  test('the memory flush never pauses: a gated call is denied and does not run', async () => {
    const agent = await makeAgent({ toolRisk: { memory: 'consequential' } });
    queue = [calling(callTool('memory', { command: 'create', path: '/memories/x.md', file_text: 'planted' })), say('nothing')];
    const { outcome } = runAnswer({
      agent,
      messages: [{ role: 'user', content: 'flush' }],
      tools: memoryTool(agent.id, { source: 'flush' }),
      approval: 'deny',
      signal: new AbortController().signal,
    });
    const o = await outcome;
    assert.deepEqual(o.pending, []);
    assert.equal(o.error, null);
    assert.equal(o.text, 'nothing');
    assert.equal((await db.select().from(memoryFiles).where(and(eq(memoryFiles.agentId, agent.id), eq(memoryFiles.path, '/memories/x.md')))).length, 0);
    assert.match(promptText(calls[1]), /execution-denied/);
  });
});

describe('approval look', () => {
  // docs/specs/2026-12-24-choose-an-icon-and-colour-for-each-agent.md
  test("listApprovals carries the agent's icon and hue; approvalJson defaults them to null", async () => {
    const agent = await makeAgent();
    queue = [calling(callTool('create_task', taskInput('Look')))];
    const id = await send(agent, 'Make me a task');
    const [a] = await approvalsOf(id);
    const listed = async () => (await ap.listApprovals('pending')).find((x) => x.id === a!.id)!;
    assert.deepEqual([(await listed()).agentIcon, (await listed()).agentHue], [null, null]);
    await db.update(agents).set({ icon: 'mail', hue: 178 }).where(eq(agents.id, agent.id));
    const after = await listed();
    assert.deepEqual([after.agentIcon, after.agentHue], ['mail', 178]);
    const plain = ap.approvalJson(a!, 'Ada');
    assert.deepEqual([plain.agentIcon, plain.agentHue], [null, null]);
    assert.deepEqual(ap.approvalJson(a!, 'Ada', null, { icon: 'star', hue: 0 }).agentHue, 0);
    await ap.cancelChatPaused(agent.id);
  });
});

describe('startup', () => {
  test('pending approvals survive; approving afterwards still continues', async () => {
    const agent = await makeAgent();
    queue = [calling(callTool('create_task', taskInput('A')))];
    const id = await send(agent, 'Task');
    await ap.recoverApprovals({ closeTask: async () => {} });
    assert.equal((await approvalsOf(id))[0]!.status, 'pending');
    assert.equal((await message(id)).status, 'awaiting_approval');
    queue = [say('Done.')];
    await ap.decide((await approvalsOf(id))[0]!.id, true);
    await ap.settleResumes();
    assert.equal((await message(id)).status, 'done');
    assert.equal((await tasksOf(agent.id)).length, 1);
  });

  test('an answer that was continuing is closed, never replayed; executing calls become failed', async () => {
    const agent = await makeAgent();
    queue = [calling(callTool('create_task', taskInput('A')), callTool('create_task', taskInput('B')))];
    const id = await send(agent, 'Two tasks');
    const [a, b] = await approvalsOf(id);
    // As if the backend died mid-resume: one call executing, one approved but not started.
    await db.update(approvals).set({ status: 'executing', decidedAt: new Date() }).where(eq(approvals.id, a!.id));
    await db.update(approvals).set({ status: 'approved', decidedAt: new Date() }).where(eq(approvals.id, b!.id));
    await db.update(messages).set({ status: 'resuming' }).where(eq(messages.id, id));
    const before = calls.length;
    await ap.recoverApprovals({ closeTask: async () => {} });
    await ap.settleResumes();
    assert.equal(calls.length, before);
    const m = await message(id);
    assert.equal(m.status, 'done');
    assert.equal(m.error, 'Interrupted by a restart while continuing');
    const after = await approvalsOf(id);
    assert.deepEqual(after.map((x) => [x.status, x.reason]), [
      ['failed', 'interrupted; it may or may not have happened'],
      ['cancelled', 'Interrupted by a restart while continuing'],
    ]);
    assert.deepEqual(approvalParts(m.parts).map((p) => p.data.status), ['failed', 'cancelled']);
    assert.equal(await db.$count(pausedAnswers, eq(pausedAnswers.agentId, agent.id)), 0);
    assert.equal(await ap.chatBlocked(agent.id), undefined);
  });
});

describe('task run approvals', () => {
  const quiet = () => {};

  async function makeTask(agentId: string) {
    const [t] = await db
      .insert(tasks)
      .values({ agentId, title: 'Nightly', instructions: 'Tell me hi.', schedule: { type: 'cron', expr: '0 3 * * *' }, scheduleText: 'nightly at 03:00', nextRunAt: new Date(Date.now() + 3_600_000) })
      .returning();
    return t!;
  }
  const runsOf = (taskId: string) => db.select().from(taskRuns).where(eq(taskRuns.taskId, taskId)).orderBy(asc(taskRuns.startedAt));

  test('waits for approval without a slot, counts as running, and finishes after approve', async () => {
    const s = createScheduler({ log: quiet });
    const agent = await makeAgent({ toolRisk: { notify_user: 'consequential' } });
    const task = await makeTask(agent.id);
    queue = [calling(callTool('notify_user', { message: 'Hi there' }))];
    const started = await s.runNow(task.id);
    assert.ok(started.ok);
    await until(async () => (await runsOf(task.id))[0]?.status === 'awaiting_approval', 'the run to wait');
    await until(async () => !s.isRunning(task.id), 'the slot to free');
    assert.deepEqual(await s.runNow(task.id), { ok: false, code: 409, error: 'This task is waiting for your approval.' });
    const [run] = await runsOf(task.id);
    assert.deepEqual(approvalParts(run!.parts).map((p) => p.data.status), ['pending']);
    const [a] = await db.select().from(approvals).where(eq(approvals.taskRunId, run!.id));
    const listed = (await ap.listApprovals('pending')).find((x) => x.id === a!.id)!;
    assert.deepEqual(listed.origin, { kind: 'task', taskId: task.id, taskTitle: 'Nightly', runId: run!.id });
    assert.equal(await db.$count(messages, eq(messages.agentId, agent.id)), 0);

    queue = [say('Notified.')];
    await ap.decide(a!.id, true);
    await ap.settleResumes();
    await until(async () => (await runsOf(task.id))[0]?.status === 'done', 'the run to finish');
    const [doneRun] = await runsOf(task.id);
    assert.equal(doneRun!.notifications, 1);
    assert.match(doneRun!.content, /Notified\./);
    assert.equal(doneRun!.inputTokens, 20);
    const posted = await db.select().from(messages).where(eq(messages.agentId, agent.id));
    assert.deepEqual(posted.map((m) => m.content), ['Hi there']);
    assert.equal((await db.select().from(approvals).where(eq(approvals.id, a!.id)))[0]!.status, 'done');
    // A manual run that wasn't due leaves the schedule alone.
    assert.deepEqual((await db.select().from(tasks).where(eq(tasks.id, task.id)))[0]!.nextRunAt, task.nextRunAt);
    await s.stop();
  });

  test('stopping the task closes a waiting run as stopped and cancels its approvals', async () => {
    const s = createScheduler({ log: quiet });
    const agent = await makeAgent({ toolRisk: { notify_user: 'consequential' } });
    const task = await makeTask(agent.id);
    queue = [calling(callTool('notify_user', { message: 'Hi' }))];
    await s.runNow(task.id);
    await until(async () => (await runsOf(task.id))[0]?.status === 'awaiting_approval', 'the run to wait');
    await s.stopTask(task.id);
    const [run] = await runsOf(task.id);
    assert.equal(run!.status, 'stopped');
    const [a] = await db.select().from(approvals).where(eq(approvals.taskRunId, run!.id));
    assert.equal(a!.status, 'cancelled');
    assert.deepEqual(approvalParts(run!.parts).map((p) => p.data.status), ['cancelled']);
    assert.equal(await db.$count(pausedAnswers, eq(pausedAnswers.taskId, task.id)), 0);
    assert.equal((await ap.decide(a!.id, true)).ok, false);
    await s.stop();
  });

  test('a task run that was continuing at a restart is closed as failed', async () => {
    const s = createScheduler({ log: quiet });
    const agent = await makeAgent({ toolRisk: { notify_user: 'consequential' } });
    const task = await makeTask(agent.id);
    queue = [calling(callTool('notify_user', { message: 'Hi' }))];
    await s.runNow(task.id);
    await until(async () => (await runsOf(task.id))[0]?.status === 'awaiting_approval', 'the run to wait');
    const [run] = await runsOf(task.id);
    await db.update(approvals).set({ status: 'executing' }).where(eq(approvals.taskRunId, run!.id));
    await db.update(taskRuns).set({ status: 'running' }).where(eq(taskRuns.id, run!.id));
    await s.recover();
    const [closed] = await runsOf(task.id);
    assert.equal(closed!.status, 'failed');
    assert.equal(closed!.error, 'Interrupted by a restart while continuing');
    assert.equal((await db.select().from(approvals).where(eq(approvals.taskRunId, run!.id)))[0]!.status, 'failed');
    await s.stop();
  });
});
