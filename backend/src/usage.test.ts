/**
 * The Usage report against an in-memory PGlite database (docs/specs/2026-12-23-usage-tracking.md).
 * Env is set before the dynamic imports, so the real data/pglite is never opened.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, beforeEach, describe, test } from 'node:test';

process.env.PGLITE_DIR = 'memory://';
delete process.env.DATABASE_URL;
const dir = mkdtempSync(join(tmpdir(), 'alfred-test-'));
const modelsFile = join(dir, 'models.json');
writeFileSync(
  modelsFile,
  JSON.stringify({
    anthropic: {
      name: 'Anthropic',
      models: [
        { id: 'priced', name: 'Priced', price: { input: 3, output: 15 } },
        { id: 'unpriced', name: 'Unpriced' },
      ],
    },
  }),
);
process.env.MODELS_FILE = modelsFile;

const { db } = await import('./db/client.js');
const { agents, compactions, messages, screenings, taskRuns, tasks, transcriptions } = await import('./db/schema.js');
const { parseRange, usageReport, usageSince } = await import('./usage.js');
const { chatCostToday, taskCostToday } = await import('./cost.js');
const { startOfLocalDay } = await import('./time.js');
const { eq } = await import('drizzle-orm');
type TaskStatus = 'active' | 'paused' | 'done' | 'failed' | 'cancelled';

const now = new Date('2026-12-22T12:00:00Z');
const today = startOfLocalDay(now);
const at = (msAfterMidnight: number) => new Date(today.getTime() + msAfterMidnight);
const HOUR = 3_600_000;

async function makeAgent(name = 'Test') {
  const [a] = await db.insert(agents).values({ name, provider: 'anthropic', model: 'priced' }).returning();
  return a!;
}

async function makeTask(agentId: string, title = 'T', status: TaskStatus = 'active') {
  const [t] = await db
    .insert(tasks)
    .values({ agentId, title, instructions: 'do it', schedule: { type: 'once', at: '2027-01-01T08:00' }, scheduleText: 's', status })
    .returning();
  return t!;
}

type Usage = { inputTokens?: number | null; outputTokens?: number | null; cost?: number | null; createdAt?: Date };

async function answer(agentId: string, u: Usage & { taskId?: string; role?: 'user' | 'assistant' } = {}) {
  await db.insert(messages).values({
    id: randomUUID(),
    agentId,
    role: u.role ?? 'assistant',
    content: 'x',
    inputTokens: u.inputTokens ?? null,
    outputTokens: u.outputTokens ?? null,
    cost: u.cost ?? null,
    taskId: u.taskId ?? null,
    createdAt: u.createdAt ?? at(HOUR),
  });
}

async function compaction(agentId: string, u: Usage = {}) {
  await db.insert(compactions).values({
    agentId,
    throughCreatedAt: at(0),
    summary: 's',
    inputTokens: u.inputTokens ?? null,
    outputTokens: u.outputTokens ?? null,
    cost: u.cost ?? null,
    createdAt: u.createdAt ?? at(HOUR),
  });
}

async function run(taskId: string, agentId: string, u: Usage = {}) {
  await db.insert(taskRuns).values({
    taskId,
    agentId,
    status: 'done',
    inputTokens: u.inputTokens ?? null,
    outputTokens: u.outputTokens ?? null,
    cost: u.cost ?? null,
    startedAt: u.createdAt ?? at(HOUR),
  });
}

async function screened(agentId: string, u: Usage & { kind?: 'chat' | 'task'; taskId?: string } = {}) {
  await db.insert(screenings).values({
    agentId,
    kind: u.kind ?? 'chat',
    taskId: u.taskId ?? null,
    toolCallId: randomUUID(),
    toolName: 'fetch_page',
    source: 'Read a page',
    verdict: 'pass',
    provider: 'anthropic',
    model: 'priced',
    inputTokens: u.inputTokens ?? null,
    outputTokens: u.outputTokens ?? null,
    cost: u.cost ?? null,
    createdAt: u.createdAt ?? at(HOUR),
  });
}

before(async () => {
  await db.select().from(agents).limit(1); // migrations ran
});

describe('usageSince', () => {
  test('today, 7d and 30d start at local midnight 0, 6 and 29 calendar days back (UTC)', () => {
    const n = new Date('2026-12-22T15:30:00Z');
    assert.equal(usageSince('today', n, 'UTC').toISOString(), '2026-12-22T00:00:00.000Z');
    assert.equal(usageSince('7d', n, 'UTC').toISOString(), '2026-12-16T00:00:00.000Z');
    assert.equal(usageSince('30d', n, 'UTC').toISOString(), '2026-11-23T00:00:00.000Z');
  });

  test('a range across the October DST change starts at local midnight, not now − 168h', () => {
    const tz = 'Europe/Copenhagen';
    // Sun 25 Oct 2026 is the change from CEST (+2) to CET (+1).
    const n = new Date('2026-10-28T10:00:00Z'); // 11:00 CET
    assert.equal(usageSince('today', n, tz).toISOString(), '2026-10-27T23:00:00.000Z');
    assert.equal(usageSince('7d', n, tz).toISOString(), '2026-10-21T22:00:00.000Z'); // 22 Oct 00:00 CEST
    assert.equal(usageSince('30d', n, tz).toISOString(), '2026-09-28T22:00:00.000Z'); // 29 Sep 00:00 CEST
  });

  test('parseRange: missing is 7d, the three ranges pass, anything else is null', () => {
    assert.equal(parseRange(undefined), '7d');
    assert.equal(parseRange('today'), 'today');
    assert.equal(parseRange('7d'), '7d');
    assert.equal(parseRange('30d'), '30d');
    assert.equal(parseRange('1y'), null);
    assert.equal(parseRange(''), null);
  });
});

describe('usageReport', () => {
  // The report covers every agent, so each test starts from an empty database.
  beforeEach(async () => {
    await db.delete(agents);
  });

  test('Chat = answers without taskId plus compactions; notifications and user messages add nothing', async () => {
    const a = await makeAgent();
    const t = await makeTask(a.id);
    await answer(a.id, { inputTokens: 1000, outputTokens: 200, cost: 0.006 });
    await answer(a.id, { role: 'user' });
    await answer(a.id, { taskId: t.id }); // notify_user from a run: no tokens, no cost
    await compaction(a.id, { inputTokens: 500, outputTokens: 50, cost: 0.002 });
    const r = await usageReport('today', now);
    const chat = r.agents[0]!.rows[0]!;
    assert.deepEqual(chat, { kind: 'chat', inputTokens: 1500, outputTokens: 250, cost: 0.008, unpriced: false });
  });

  test("Today's Chat and task cost match chatCostToday and taskCostToday", async () => {
    const a = await makeAgent();
    const t1 = await makeTask(a.id, 'One');
    const t2 = await makeTask(a.id, 'Two');
    await answer(a.id, { inputTokens: 10, outputTokens: 10, cost: 0.123456 });
    await answer(a.id, { inputTokens: 10, outputTokens: 10, cost: 0.1, createdAt: at(-HOUR) }); // yesterday
    await compaction(a.id, { inputTokens: 1, cost: 0.05 });
    await run(t1.id, a.id, { inputTokens: 5, cost: 0.2 });
    await run(t2.id, a.id, { inputTokens: 5, cost: 0.3 });
    await run(t2.id, a.id, { inputTokens: 5, cost: 0.4, createdAt: at(-HOUR) }); // yesterday
    const r = await usageReport('today', now);
    const rows = r.agents[0]!.rows;
    const taskSum = rows.filter((x) => x.kind === 'task').reduce((s, x) => s + x.cost, 0);
    assert.equal(rows[0]!.cost, await chatCostToday(a.id, now));
    assert.equal(Math.round(taskSum * 1e6) / 1e6, await taskCostToday(a.id, now));
  });

  test('a new run grows the task row, the agent total and the overall total by exactly its usage', async () => {
    const a = await makeAgent('A');
    const b = await makeAgent('B');
    const t = await makeTask(a.id, 'Digest');
    await answer(a.id, { inputTokens: 100, outputTokens: 10, cost: 0.01 });
    await answer(b.id, { inputTokens: 100, outputTokens: 10, cost: 0.02 });
    await run(t.id, a.id, { inputTokens: 1000, outputTokens: 100, cost: 0.1 });
    const before = await usageReport('today', now);
    await run(t.id, a.id, { inputTokens: 2000, outputTokens: 300, cost: 0.25 });
    const after = await usageReport('today', now);

    const row = (r: typeof before) => r.agents.find((x) => x.id === a.id)!.rows.find((x) => x.kind === 'task')!;
    const agentTotal = (r: typeof before) => r.agents.find((x) => x.id === a.id)!.total;
    assert.equal(row(after).inputTokens - row(before).inputTokens, 2000);
    assert.equal(row(after).outputTokens - row(before).outputTokens, 300);
    assert.equal(row(after).cost, 0.35);
    assert.equal(agentTotal(after).cost, 0.36);
    assert.equal(agentTotal(after).inputTokens - agentTotal(before).inputTokens, 2000);
    assert.equal(after.total.cost, 0.38);
    assert.equal(after.total.inputTokens - before.total.inputTokens, 2000);
    assert.equal(after.total.outputTokens - before.total.outputTokens, 300);
  });

  test('null cost with tokens is unpriced at $0; a mix is priced and unpriced; the flag propagates', async () => {
    const a = await makeAgent('OnlyUnpriced');
    await answer(a.id, { inputTokens: 100, outputTokens: 10, cost: null });
    const b = await makeAgent('Mixed');
    await answer(b.id, { inputTokens: 100, outputTokens: 10, cost: 0.5 });
    await answer(b.id, { inputTokens: 100, outputTokens: 10, cost: null });
    const c = await makeAgent('Priced');
    await answer(c.id, { inputTokens: 100, outputTokens: 10, cost: 0.1 });

    const r = await usageReport('today', now);
    const get = (id: string) => r.agents.find((x) => x.id === id)!;
    assert.deepEqual(get(a.id).rows[0], { kind: 'chat', inputTokens: 100, outputTokens: 10, cost: 0, unpriced: true });
    assert.equal(get(a.id).total.unpriced, true);
    assert.equal(get(b.id).rows[0]!.cost, 0.5);
    assert.equal(get(b.id).rows[0]!.unpriced, true);
    assert.equal(get(b.id).total.unpriced, true);
    assert.equal(get(c.id).total.unpriced, false);
    assert.equal(r.total.unpriced, true);
    assert.equal(r.total.cost, 0.6);
  });

  test('an unpriced task run flags only its row, the agent and the total', async () => {
    const a = await makeAgent();
    const t = await makeTask(a.id);
    await answer(a.id, { inputTokens: 1, cost: 0.01 });
    await run(t.id, a.id, { inputTokens: 50, outputTokens: 5, cost: null });
    const r = await usageReport('today', now);
    const [chat, task] = r.agents[0]!.rows;
    assert.equal(chat!.unpriced, false);
    assert.equal(task!.unpriced, true);
    assert.equal(r.agents[0]!.total.unpriced, true);
    assert.equal(r.total.unpriced, true);
  });

  test('rows before since are left out; yesterday counts under 7d but not today', async () => {
    const a = await makeAgent();
    await answer(a.id, { inputTokens: 10, cost: 0.01, createdAt: at(-HOUR) }); // yesterday
    await answer(a.id, { inputTokens: 99, cost: 9, createdAt: new Date(usageSince('30d', now).getTime() - 60_000) });
    assert.deepEqual((await usageReport('today', now)).agents, []);
    const week = await usageReport('7d', now);
    assert.equal(week.agents[0]!.rows[0]!.inputTokens, 10);
    assert.equal(week.since, usageSince('7d', now).toISOString());
    assert.equal((await usageReport('30d', now)).agents[0]!.rows[0]!.inputTokens, 10);
  });

  test('ended tasks show only with usage in range; active and paused show at zero; Chat first at zero', async () => {
    const a = await makeAgent();
    const cancelled = await makeTask(a.id, 'Cancelled with run', 'cancelled');
    const failed = await makeTask(a.id, 'Failed, old run', 'failed');
    await makeTask(a.id, 'Done, no run', 'done');
    await makeTask(a.id, 'Quiet active', 'active');
    await makeTask(a.id, 'Quiet paused', 'paused');
    await run(cancelled.id, a.id, { inputTokens: 10, cost: 0.02 });
    await run(failed.id, a.id, { inputTokens: 10, cost: 0.02, createdAt: at(-HOUR) });

    const rows = (await usageReport('today', now)).agents[0]!.rows;
    assert.deepEqual(rows[0], { kind: 'chat', inputTokens: 0, outputTokens: 0, cost: 0, unpriced: false });
    const tasksShown = rows.flatMap((x) => (x.kind === 'task' ? [[x.title, x.status]] : []));
    assert.deepEqual(tasksShown, [
      ['Cancelled with run', 'cancelled'],
      ['Quiet active', 'active'],
      ['Quiet paused', 'paused'],
    ]);
  });

  test('agents without usage are left out; agents sort by cost then name, tasks by cost then title', async () => {
    await makeAgent('Idle'); // no usage at all
    const idleTasks = await makeAgent('Idle with a task');
    await makeTask(idleTasks.id, 'Quiet');
    const b = await makeAgent('Bravo');
    const a = await makeAgent('Alpha');
    const c = await makeAgent('Charlie');
    await answer(a.id, { inputTokens: 1, cost: 0.1 });
    await answer(b.id, { inputTokens: 1, cost: 0.1 });
    await answer(c.id, { inputTokens: 1, cost: 0.5 });
    const tz = await makeTask(c.id, 'Zeta');
    const ta = await makeTask(c.id, 'Alpha task');
    const tb = await makeTask(c.id, 'Beta task');
    await run(tz.id, c.id, { inputTokens: 1, cost: 0.3 });
    await run(ta.id, c.id, { inputTokens: 1, cost: 0.1 });
    await run(tb.id, c.id, { inputTokens: 1, cost: 0.1 });

    const r = await usageReport('today', now);
    assert.deepEqual(
      r.agents.map((x) => x.name),
      ['Charlie', 'Alpha', 'Bravo'],
    );
    assert.deepEqual(
      r.agents[0]!.rows.map((x) => (x.kind === 'chat' ? 'Chat' : x.kind === 'task' ? x.title : 'Screening')),
      ['Chat', 'Zeta', 'Alpha task', 'Beta task'],
    );
  });

  test('money sums are rounded to 6 decimals', async () => {
    const a = await makeAgent();
    const t = await makeTask(a.id);
    await answer(a.id, { inputTokens: 1, cost: 0.1 });
    await compaction(a.id, { inputTokens: 1, cost: 0.2 });
    await run(t.id, a.id, { inputTokens: 1, cost: 0.000001 });
    const r = await usageReport('today', now);
    assert.equal(r.agents[0]!.rows[0]!.cost, 0.3);
    assert.equal(r.agents[0]!.total.cost, 0.300001);
    assert.equal(r.total.cost, 0.300001);
  });

  test("agents carry their icon and hue (null until set)", async () => {
    // docs/specs/2026-12-24-choose-an-icon-and-colour-for-each-agent.md
    const a = await makeAgent('Look');
    await answer(a.id, { inputTokens: 1, outputTokens: 1, cost: 0.01 });
    let r = await usageReport('today', now);
    assert.deepEqual([r.agents[0]!.icon, r.agents[0]!.hue], [null, null]);
    await db.update(agents).set({ icon: 'mail', hue: 178 }).where(eq(agents.id, a.id));
    r = await usageReport('today', now);
    assert.deepEqual([r.agents[0]!.icon, r.agents[0]!.hue], ['mail', 178]);
  });
});

describe('screening', () => {
  beforeEach(async () => {
    await db.delete(agents);
  });

  test('each agent gets a Screening row that sums its screenings; it is in the agent total and the overall total', async () => {
    const a = await makeAgent('A');
    const b = await makeAgent('B');
    await answer(a.id, { inputTokens: 100, outputTokens: 10, cost: 0.01 });
    await screened(a.id, { inputTokens: 1000, outputTokens: 100, cost: 0.004 });
    await screened(a.id, { inputTokens: 500, outputTokens: 50, cost: 0.002, kind: 'task' });
    await screened(a.id, { inputTokens: 7, cost: 0.5, createdAt: at(-HOUR) }); // yesterday
    await screened(b.id, { inputTokens: 300, outputTokens: 30, cost: 0.001 });
    const r = await usageReport('today', now);
    const get = (id: string) => r.agents.find((x) => x.id === id)!;
    const rowA = get(a.id).rows.find((x) => x.kind === 'screening');
    assert.deepEqual(rowA, { kind: 'screening', inputTokens: 1500, outputTokens: 150, cost: 0.006, unpriced: false });
    assert.equal(get(a.id).rows.at(-1)!.kind, 'screening');
    assert.equal(get(a.id).total.cost, 0.016);
    assert.equal(get(a.id).total.inputTokens, 1600);
    // Counted for the agent it screened for; an agent with only screening shows up.
    assert.deepEqual(get(b.id).rows.find((x) => x.kind === 'screening'), { kind: 'screening', inputTokens: 300, outputTokens: 30, cost: 0.001, unpriced: false });
    assert.equal(r.total.cost, 0.017);
    // Yesterday's screening is in 7d.
    const week = await usageReport('7d', now);
    assert.equal(week.agents.find((x) => x.id === a.id)!.rows.find((x) => x.kind === 'screening')!.inputTokens, 1507);
  });

  test('an agent without screenings has no Screening row; an unpriced screening flags its row', async () => {
    const a = await makeAgent('A');
    const b = await makeAgent('B');
    await answer(a.id, { inputTokens: 1, cost: 0.01 });
    await screened(b.id, { inputTokens: 40, outputTokens: 4, cost: null });
    const r = await usageReport('today', now);
    assert.ok(!r.agents.find((x) => x.id === a.id)!.rows.some((x) => x.kind === 'screening'));
    const row = r.agents.find((x) => x.id === b.id)!.rows.find((x) => x.kind === 'screening')!;
    assert.deepEqual(row, { kind: 'screening', inputTokens: 40, outputTokens: 4, cost: 0, unpriced: true });
  });

  test("taskCostToday adds today's task-kind screening cost, not chat-kind or earlier days", async () => {
    const a = await makeAgent();
    const t = await makeTask(a.id);
    await run(t.id, a.id, { inputTokens: 5, cost: 0.2 });
    assert.equal(await taskCostToday(a.id, now), 0.2);
    await screened(a.id, { kind: 'task', taskId: t.id, inputTokens: 1, cost: 0.03 });
    await screened(a.id, { kind: 'task', inputTokens: 1, cost: 0.02 });
    await screened(a.id, { kind: 'chat', inputTokens: 1, cost: 0.4 });
    await screened(a.id, { kind: 'task', inputTokens: 1, cost: 0.9, createdAt: at(-HOUR) });
    const total = await taskCostToday(a.id, now);
    assert.equal(Math.round(total * 1e6) / 1e6, 0.25);
    // Another agent's screening doesn't count.
    const b = await makeAgent('B');
    await screened(b.id, { kind: 'task', inputTokens: 1, cost: 1 });
    assert.equal(Math.round((await taskCostToday(a.id, now)) * 1e6) / 1e6, 0.25);
    // Screening alone, with no task run, still counts toward the cap.
    assert.equal(await taskCostToday(b.id, now), 1);
  });
});

describe('voice', () => {
  beforeEach(async () => {
    await db.delete(agents);
  });

  async function voiced(agentId: string, seconds: number, cost: number | null, createdAt = at(HOUR)) {
    await db.insert(transcriptions).values({ agentId, provider: 'openai', model: 'gpt-4o-transcribe', seconds, cost, createdAt });
  }

  test('a Voice row sums seconds and cost with zero tokens, after the tasks and before Screening', async () => {
    const a = await makeAgent('A');
    const t = await makeTask(a.id, 'T');
    await run(t.id, a.id, { inputTokens: 5, cost: 0.2 });
    await screened(a.id, { inputTokens: 10, cost: 0.001 });
    await voiced(a.id, 90, 0.009);
    await voiced(a.id, 30, 0.003);
    await voiced(a.id, 600, 1, at(-HOUR)); // yesterday
    const r = await usageReport('today', now);
    const rows = r.agents[0]!.rows;
    assert.deepEqual(rows.map((x) => x.kind), ['chat', 'task', 'voice', 'screening']);
    assert.deepEqual(rows[2], { kind: 'voice', seconds: 120, inputTokens: 0, outputTokens: 0, cost: 0.012, unpriced: false });
    assert.equal(r.agents[0]!.total.cost, 0.213);
    assert.equal(r.total.cost, 0.213);
    const week = await usageReport('7d', now);
    assert.equal(week.agents[0]!.rows.find((x) => x.kind === 'voice')!.cost, 1.012);
  });

  test('no Voice row without transcriptions in range; an unpriced voice-only agent still shows', async () => {
    const a = await makeAgent('A');
    const b = await makeAgent('B');
    await answer(a.id, { inputTokens: 1, cost: 0.01 });
    await voiced(a.id, 60, 0.006, at(-HOUR)); // yesterday only
    await voiced(b.id, 45, null);
    const r = await usageReport('today', now);
    assert.ok(!r.agents.find((x) => x.id === a.id)!.rows.some((x) => x.kind === 'voice'));
    const bAgent = r.agents.find((x) => x.id === b.id)!;
    assert.deepEqual(bAgent.rows.find((x) => x.kind === 'voice'), { kind: 'voice', seconds: 45, inputTokens: 0, outputTokens: 0, cost: 0, unpriced: true });
    assert.equal(bAgent.total.unpriced, true);
  });

  test("transcriptions don't change taskCostToday or chatCostToday", async () => {
    const a = await makeAgent();
    const t = await makeTask(a.id);
    await run(t.id, a.id, { inputTokens: 5, cost: 0.2 });
    await answer(a.id, { inputTokens: 5, cost: 0.1 });
    const [task, chat] = [await taskCostToday(a.id, now), await chatCostToday(a.id, now)];
    await voiced(a.id, 120, 0.5);
    assert.equal(await taskCostToday(a.id, now), task);
    assert.equal(await chatCostToday(a.id, now), chat);
  });
});
