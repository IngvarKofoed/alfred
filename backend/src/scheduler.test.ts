/**
 * The scheduler against an in-memory PGlite database, with the model run injected.
 * Env is set before the dynamic imports, so the real data/pglite is never opened.
 */
import assert from 'node:assert/strict';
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
    google: { name: 'Google', models: [{ id: 'gemini-2.5-flash', name: 'Flash', price: { input: 1, output: 1 } }] },
  }),
);
process.env.MODELS_FILE = modelsFile;

const { db } = await import('./db/client.js');
const { agents, messages, taskRuns, tasks } = await import('./db/schema.js');
const { createScheduler } = await import('./scheduler.js');
const { computeCost, costOf, taskCostToday } = await import('./cost.js');
const { taskSupport } = await import('./llm.js');
const { eq, asc } = await import('drizzle-orm');
type RunFn = import('./scheduler.js').RunFn;
type Schedule = import('./db/schema.js').Schedule;

let clock = new Date('2026-12-22T11:00:00Z');
const now = () => clock;
const quiet = () => {};

async function makeAgent(budget = 10) {
  const [a] = await db
    .insert(agents)
    .values({ name: 'Test', provider: 'anthropic', model: 'priced', dailyBudgetUsd: budget })
    .returning();
  return a!;
}

async function makeTask(agentId: string, schedule: Schedule, extra: object = {}) {
  const [t] = await db
    .insert(tasks)
    .values({ agentId, title: 'T', instructions: 'do it', schedule, scheduleText: 's', nextRunAt: clock, ...extra })
    .returning();
  return t!;
}

const getTask = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!;
const getRuns = (id: string) => db.select().from(taskRuns).where(eq(taskRuns.taskId, id)).orderBy(asc(taskRuns.startedAt));
const notices = (agentId: string) => db.select().from(messages).where(eq(messages.agentId, agentId));

/** A run function whose result the test controls. */
function fakeRun(result: { error?: string; notify?: number; cost?: number; hang?: boolean } = {}): RunFn {
  return async (ctx) => {
    for (let i = 0; i < (result.notify ?? 0); i++) {
      ctx.state.notifications++;
      await db.update(taskRuns).set({ notifications: ctx.state.notifications }).where(eq(taskRuns.id, ctx.runId));
    }
    if (result.hang) {
      await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve()));
    }
    return { content: result.error ? '' : 'did it', parts: null, cost: result.cost ?? 0.01, error: result.error ?? null };
  };
}

async function settle(s: { isRunning: (id: string) => boolean }, id: string) {
  for (let i = 0; i < 200 && s.isRunning(id); i++) await new Promise((r) => setTimeout(r, 5));
}

before(async () => {
  await db.select().from(agents).limit(1); // migrations ran
});

describe('cost', () => {
  test('computeCost and costOf use the price table', () => {
    assert.equal(computeCost({ input: 3, output: 15 }, { inputTokens: 1_000_000, outputTokens: 100_000 }), 4.5);
    assert.equal(costOf('anthropic', 'priced', { inputTokens: 2000, outputTokens: 1000 }), 0.021);
    assert.equal(costOf('anthropic', 'unpriced', { inputTokens: 2000 }), null);
  });

  test('task support: no price, and Gemini without mixed tools', () => {
    assert.deepEqual(taskSupport('anthropic', 'priced'), { ok: true });
    assert.deepEqual(taskSupport('anthropic', 'unpriced'), { ok: false, reason: 'no-price' });
    assert.deepEqual(taskSupport('google', 'gemini-2.5-flash'), { ok: false, reason: 'no-mixed-tools' });
  });
});

describe('scheduler', () => {
  // Tests share one database: earlier tests' tasks must not take the run slots.
  beforeEach(async () => {
    await db.update(tasks).set({ status: 'cancelled' });
  });

  test('a due cron task runs once and moves to its next time; cost counts today', async () => {
    const agent = await makeAgent();
    const task = await makeTask(agent.id, { type: 'cron', expr: '0 8 * * *' });
    const s = createScheduler({ run: fakeRun({ cost: 0.25 }), now, log: quiet });
    await s.tick();
    await settle(s, task.id);
    const runs = await getRuns(task.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.status, 'done');
    assert.equal(runs[0]!.content, 'did it');
    const t = await getTask(task.id);
    assert.equal(t.nextRunAt?.toISOString(), '2026-12-23T07:00:00.000Z');
    assert.equal(await taskCostToday(agent.id, clock), 0.25);
    await s.tick(); // not due any more
    await settle(s, task.id);
    assert.equal((await getRuns(task.id)).length, 1);
  });

  test('budget: skipped, recorded once per day, one notice per agent per day; one-off fails at once', async () => {
    const agent = await makeAgent(0);
    const cron = await makeTask(agent.id, { type: 'cron', expr: '0 8 * * *' });
    const once = await makeTask(agent.id, { type: 'once', at: clock.toISOString() });
    let calls = 0;
    const s = createScheduler({ run: async (ctx) => (calls++, fakeRun()(ctx)), now, log: quiet });
    await s.tick();
    assert.equal(calls, 0);
    assert.equal((await getRuns(cron.id))[0]?.status, 'skipped_budget');
    assert.equal((await getTask(once.id)).status, 'failed');
    const texts = (await notices(agent.id)).map((m) => m.content);
    assert.equal(texts.filter((t) => t.includes('reached its daily cost cap')).length, 1);
    assert.equal(texts.filter((t) => t.startsWith('Reminder "T" didn\'t run')).length, 1);
    assert.ok((await notices(agent.id)).every((m) => m.provider === null && m.role === 'assistant'));

    // Run now on the cron task: recorded again, no second cap notice.
    const r = await s.runNow(cron.id);
    assert.equal(r.ok && r.run.status, 'skipped_budget');
    assert.equal((await getRuns(cron.id)).length, 2);
    // A scheduled skip later the same day isn't recorded again.
    await db.update(tasks).set({ nextRunAt: clock }).where(eq(tasks.id, cron.id));
    await s.tick();
    assert.equal((await getRuns(cron.id)).length, 2);
    assert.equal((await notices(agent.id)).filter((m) => m.content.includes('reached its daily cost cap')).length, 1);
  });

  test('one-off: retried, then failed with a notice on the third attempt', async () => {
    const agent = await makeAgent();
    const task = await makeTask(agent.id, { type: 'once', at: clock.toISOString() });
    const s = createScheduler({ run: fakeRun({ error: 'boom' }), now, log: quiet });
    for (let i = 0; i < 3; i++) {
      await s.tick();
      await settle(s, task.id);
    }
    const t = await getTask(task.id);
    assert.equal(t.status, 'failed');
    assert.equal(t.consecutiveFailures, 3);
    assert.equal((await getRuns(task.id)).length, 3);
    const texts = (await notices(agent.id)).map((m) => m.content);
    assert.deepEqual(texts, ['Reminder "T" didn\'t run: boom']);
    // Run now on the failed reminder: done on success.
    const s2 = createScheduler({ run: fakeRun(), now, log: quiet });
    const r = await s2.runNow(task.id);
    assert.equal(r.ok && r.run.status, 'running');
    await settle(s2, task.id);
    assert.equal((await getTask(task.id)).status, 'done');
    // Done tasks can't run again.
    const again = await s2.runNow(task.id);
    assert.equal(again.ok, false);
    assert.equal(!again.ok && again.code, 409);
  });

  test('one-off: a failed run that already notified counts as done', async () => {
    const agent = await makeAgent();
    const task = await makeTask(agent.id, { type: 'once', at: clock.toISOString() });
    const s = createScheduler({ run: fakeRun({ error: 'late error', notify: 1 }), now, log: quiet });
    await s.tick();
    await settle(s, task.id);
    assert.equal((await getTask(task.id)).status, 'done');
    assert.equal((await getRuns(task.id))[0]!.notifications, 1);
  });

  test('cron: three failures in a row pause the task', async () => {
    const agent = await makeAgent();
    const task = await makeTask(agent.id, { type: 'cron', expr: '0 8 * * *' });
    const s = createScheduler({ run: fakeRun({ error: 'boom' }), now, log: quiet });
    for (let i = 0; i < 3; i++) {
      await db.update(tasks).set({ nextRunAt: clock }).where(eq(tasks.id, task.id));
      await s.tick();
      await settle(s, task.id);
    }
    assert.equal((await getTask(task.id)).status, 'paused');
    assert.match((await notices(agent.id))[0]!.content, /paused after 3 failed runs/);
  });

  test('stopping a run records it as stopped; timeouts fail; never two runs of one task', async () => {
    const agent = await makeAgent();
    const task = await makeTask(agent.id, { type: 'cron', expr: '0 8 * * *' });
    const s = createScheduler({ run: fakeRun({ hang: true }), now, log: quiet });
    const r = await s.runNow(task.id);
    assert.equal(r.ok, true);
    const dup = await s.runNow(task.id);
    assert.equal(!dup.ok && dup.code, 409);
    await s.stopTask(task.id);
    assert.equal((await getRuns(task.id))[0]!.status, 'stopped');

    const s2 = createScheduler({ run: fakeRun({ hang: true }), now, log: quiet, timeoutMs: 20 });
    await s2.runNow(task.id);
    await settle(s2, task.id);
    const runs = await getRuns(task.id);
    assert.equal(runs.at(-1)!.status, 'failed');
    assert.equal(runs.at(-1)!.error, 'timed out');
  });

  test('at most 2 runs at once', async () => {
    const agent = await makeAgent();
    const a = await makeTask(agent.id, { type: 'cron', expr: '0 8 * * *' });
    const b = await makeTask(agent.id, { type: 'cron', expr: '0 8 * * *' });
    const c = await makeTask(agent.id, { type: 'cron', expr: '0 8 * * *' });
    const s = createScheduler({ run: fakeRun({ hang: true }), now, log: quiet });
    assert.equal((await s.runNow(a.id)).ok, true);
    assert.equal((await s.runNow(b.id)).ok, true);
    const third = await s.runNow(c.id);
    assert.equal(!third.ok && third.error, 'Both task run slots are busy; try again shortly.');
    await s.stopAgent(agent.id);
  });

  test('restart: running rows become failed "interrupted by restart"; a cron task moves on without counting', async () => {
    const agent = await makeAgent();
    const task = await makeTask(agent.id, { type: 'cron', expr: '0 8 * * *' }, { consecutiveFailures: 2 });
    await db.insert(taskRuns).values({ taskId: task.id, agentId: agent.id, status: 'running', startedAt: clock });
    const s = createScheduler({ run: fakeRun(), now, log: quiet });
    await s.recover();
    const [run] = await getRuns(task.id);
    assert.equal(run!.status, 'failed');
    assert.equal(run!.error, 'interrupted by restart');
    const t = await getTask(task.id);
    assert.equal(t.status, 'active');
    assert.equal(t.consecutiveFailures, 2);
    assert.equal(t.nextRunAt?.toISOString(), '2026-12-23T07:00:00.000Z');
  });

  test('shutdown aborts runs as interrupted', async () => {
    const agent = await makeAgent();
    const task = await makeTask(agent.id, { type: 'cron', expr: '0 8 * * *' });
    const s = createScheduler({ run: fakeRun({ hang: true }), now, log: quiet });
    await s.runNow(task.id);
    await s.stop();
    const [run] = await getRuns(task.id);
    assert.equal(run!.status, 'failed');
    assert.equal(run!.error, 'interrupted by restart');
  });

  test('missed times run once: a long-overdue task runs a single time', async () => {
    const agent = await makeAgent();
    const task = await makeTask(agent.id, { type: 'cron', expr: '0 * * * *' }, { nextRunAt: new Date(clock.getTime() - 5 * 3600_000) });
    const s = createScheduler({ run: fakeRun(), now, log: quiet });
    await s.tick();
    await settle(s, task.id);
    await s.tick();
    await settle(s, task.id);
    assert.equal((await getRuns(task.id)).length, 1);
    assert.ok((await getTask(task.id)).nextRunAt! > clock);
  });
});
