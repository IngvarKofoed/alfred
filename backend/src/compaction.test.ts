/**
 * Compaction: the trigger and cutoff rules, the prompt-size estimate, chunked summaries, the
 * summary turn in the model's history, and stop/failure, against an in-memory PGlite database.
 * The memory flush and summary calls are injected; no model is called.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

process.env.PGLITE_DIR = 'memory://';
delete process.env.DATABASE_URL;
process.env.ANTHROPIC_API_KEY ||= 'test-key-never-used';
const dir = mkdtempSync(join(tmpdir(), 'alfred-test-'));
const modelsFile = join(dir, 'models.json');
writeFileSync(
  modelsFile,
  JSON.stringify({
    anthropic: {
      name: 'Anthropic',
      models: [
        { id: 'small', name: 'Small', price: { input: 1, output: 5 }, contextWindow: 6_000 },
        { id: 'big', name: 'Big', price: { input: 1, output: 5 }, contextWindow: 1_000_000 },
        { id: 'plain', name: 'Plain' },
      ],
    },
  }),
);
process.env.MODELS_FILE = modelsFile;

const { db } = await import('./db/client.js');
const { agents, compactions, messages } = await import('./db/schema.js');
const c = await import('./compaction.js');
const { toModelMessages } = await import('./history.js');
const { contextWindowFor, availableProviders } = await import('./llm.js');
const { eq } = await import('drizzle-orm');
type FlushFn = import('./compaction.js').FlushFn;
type SummarizeFn = import('./compaction.js').SummarizeFn;

const t0 = Date.UTC(2026, 11, 22, 10, 0);
const at = (min: number) => new Date(t0 + min * 60_000);

type Row = Parameters<typeof c.estimateContext>[0][number];
const row = (id: string, role: 'user' | 'assistant', content: string, min: number, extra: Partial<Row> = {}): Row => ({
  id,
  role,
  content,
  createdAt: at(min),
  sources: null,
  provider: role === 'assistant' ? 'anthropic' : null,
  taskId: null,
  contextTokens: null,
  outputTokens: null,
  ...extra,
});

async function makeAgent(model = 'small') {
  const [a] = await db.insert(agents).values({ name: 'T', provider: 'anthropic', model }).returning();
  return a!;
}

/** n alternating messages of `chars` characters each, a minute apart. */
async function conversation(agentId: string, n: number, chars = 100, from = 0) {
  for (let i = 0; i < n; i++) {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    await db.insert(messages).values({
      id: `${agentId}-${from + i}`,
      agentId,
      role,
      content: `m${from + i} ${'x'.repeat(chars)}`,
      provider: role === 'assistant' ? 'anthropic' : null,
      createdAt: at(from + i),
    });
  }
}

const okFlush = (text = 'Saved: vegetarian.', calls: unknown[] = []): FlushFn => async (args) => {
  calls.push(args);
  return { text, changes: 1, inputTokens: 100, outputTokens: 10, cost: 0.001, error: null, stopped: false };
};

const okSummarize = (calls: { prompt: string }[] = []): SummarizeFn => async (args) => {
  calls.push(args);
  return { text: `summary ${calls.length}`, inputTokens: 1000, outputTokens: 100 };
};

describe('limits', () => {
  test('trigger is min(70% of the window, 100k); kept turns min(20%, 20k)', () => {
    assert.equal(c.triggerTokens(6_000), 4_200);
    assert.equal(c.triggerTokens(1_000_000), c.TRIGGER_CAP);
    assert.equal(c.TRIGGER_CAP, 100_000);
    assert.equal(c.keepTokens(6_000), 1_200);
    assert.equal(c.keepTokens(1_000_000), c.KEEP_CAP);
    assert.equal(c.KEEP_CAP, 20_000);
  });

  test('contextWindow from models.json, default 128,000', () => {
    assert.equal(contextWindowFor('anthropic', 'small'), 6_000);
    assert.equal(contextWindowFor('anthropic', 'plain'), 128_000);
    assert.equal(contextWindowFor('anthropic', 'unknown'), 128_000);
    const models = availableProviders()[0]!.models;
    assert.deepEqual(models.map((m) => m.contextWindow), [6_000, 1_000_000, 128_000]);
  });
});

describe('estimateContext', () => {
  test('last usable answer: its first-step prompt size plus 4 chars per token for it and after it', () => {
    const h = [
      row('u1', 'user', 'a'.repeat(400), 0),
      row('a1', 'assistant', 'b'.repeat(40), 1, { contextTokens: 1_000, outputTokens: 50 }),
      row('u2', 'user', 'c'.repeat(400), 2),
    ];
    const stamp = toModelMessages([h[2]!])[0]!.content as string;
    assert.equal(c.estimateContext(h, undefined), 1_000 + Math.ceil((40 + stamp.length) / 4));
  });

  test('a failed answer has no value; the one before it is used', () => {
    const h = [
      row('u1', 'user', 'q', 0),
      row('a1', 'assistant', 'a', 1, { contextTokens: 500, outputTokens: 10 }),
      row('u2', 'user', 'q', 2),
      row('a2', 'assistant', 'partial', 3), // failed: contextTokens null
      row('u3', 'user', 'q', 4),
    ];
    assert.ok(c.estimateContext(h, undefined) > 510);
    assert.ok(c.estimateContext(h, undefined) < 600);
  });

  test('values from answers at or before the latest compaction are ignored', () => {
    const h = [
      row('u1', 'user', 'q'.repeat(40), 10),
      row('a1', 'assistant', 'a'.repeat(40), 11, { contextTokens: 90_000, outputTokens: 10 }),
      row('u2', 'user', 'q'.repeat(40), 12),
    ];
    const latest = { summary: 's'.repeat(400), throughCreatedAt: at(5), createdAt: at(11) };
    const est = c.estimateContext(h, latest, new Map(), 400);
    const chars = toModelMessages(h, new Map(), latest).reduce((n, m) => n + (m.content as string).length, 0);
    assert.equal(est, Math.ceil((chars + 400) / 4));
    // An answer after the compaction counts again.
    const later = { ...latest, createdAt: at(10) };
    assert.ok(c.estimateContext(h, later) > 90_000);
  });

  test('no usable value: the whole model-facing history at 4 characters per token', () => {
    const h = [row('u1', 'user', 'x'.repeat(4_000), 0), row('a1', 'assistant', 'y'.repeat(4_000), 1)];
    const est = c.estimateContext(h, undefined);
    assert.ok(est >= 2_000 && est < 2_020);
  });
});

describe('chooseCutoff', () => {
  test('auto keeps what fits in 20% of the window, at least 4 messages', () => {
    // 1,200 tokens kept on a 6,000 window: ~4,800 characters; each message ~440 characters
    const h = Array.from({ length: 30 }, (_, i) => row(`m${i}`, i % 2 ? 'assistant' : 'user', 'x'.repeat(400), i));
    const cut = c.chooseCutoff(h, 6_000, 'auto')!;
    const kept = h.filter((m) => m.createdAt > cut);
    assert.ok(kept.length >= 10 && kept.length <= 12, `kept ${kept.length}`);
    // Big messages: still at least the last 4
    const big = Array.from({ length: 6 }, (_, i) => row(`b${i}`, i % 2 ? 'assistant' : 'user', 'x'.repeat(10_000), i));
    assert.equal(c.chooseCutoff(big, 6_000, 'auto')?.getTime(), at(1).getTime());
  });

  test('the 20k cap applies on big windows', () => {
    const h = Array.from({ length: 400 }, (_, i) => row(`m${i}`, i % 2 ? 'assistant' : 'user', 'x'.repeat(2_000), i));
    const cut = c.chooseCutoff(h, 1_000_000, 'auto')!;
    const kept = h.filter((m) => m.createdAt > cut).length;
    // 20,000 tokens ≈ 80,000 characters ≈ 38 messages of ~2,040 characters
    assert.ok(kept >= 36 && kept <= 40, `kept ${kept}`);
  });

  test('manual keeps exactly the last 4; too little gives undefined', () => {
    const h = Array.from({ length: 6 }, (_, i) => row(`m${i}`, i % 2 ? 'assistant' : 'user', 'x', i));
    assert.equal(c.chooseCutoff(h, 6_000, 'manual')?.getTime(), at(1).getTime());
    assert.equal(c.chooseCutoff(h.slice(0, 4), 6_000, 'manual'), undefined);
    assert.equal(c.chooseCutoff(h, 6_000, 'auto'), undefined); // all fit in the kept share
  });

  test('empty failed answers don\'t count, and a cutoff never splits equal times', () => {
    const h = [
      row('m0', 'user', 'x', 0),
      row('m1', 'assistant', 'x', 1),
      row('m2', 'user', 'x', 2),
      row('m3', 'assistant', 'x', 2), // same time as m2
      row('m4', 'user', 'x', 3),
      row('m5', 'assistant', '', 4), // failed, empty
      row('m6', 'user', 'x', 5),
    ];
    // last 4 model-facing: m3, m4, m6 and m2 (same time as m3), so the cutoff is m1
    assert.equal(c.chooseCutoff(h, 6_000, 'manual')?.getTime(), at(1).getTime());
  });
});

describe('the summary in the model history', () => {
  const s = { summary: 'Earlier: boiler booked.', throughCreatedAt: at(1) };

  test('merged into the first kept user turn', () => {
    const out = toModelMessages([row('a', 'user', 'old', 0), row('b', 'assistant', 'old', 1), row('c', 'user', 'new', 2), row('d', 'assistant', 'ok', 3)], new Map(), s);
    assert.equal(out.length, 2);
    assert.match(out[0]!.content as string, /^\[Summary of the conversation before .*\]\nEarlier: boiler booked\.\n\n\[Sent .*\]\nnew$/);
  });

  test('its own user turn when the first kept message is an answer', () => {
    const out = toModelMessages([row('b', 'assistant', 'old', 1), row('c', 'assistant', 'note', 2), row('d', 'user', 'q', 3)], new Map(), s);
    assert.deepEqual(out.map((m) => m.role), ['user', 'assistant', 'user']);
    assert.match(out[0]!.content as string, /^\[Summary of the conversation before/);
  });
});

describe('compact', () => {
  test('flush, summary and a stored row; the flush doesn\'t see the pending message', async () => {
    const agent = await makeAgent();
    await conversation(agent.id, 30, 400);
    const flushCalls: { messages: { role: string; content: unknown }[]; messageId: string | null }[] = [];
    const sumCalls: { prompt: string }[] = [];
    const r = await c.compact(agent, {
      mode: 'auto',
      signal: new AbortController().signal,
      pendingId: `${agent.id}-28`,
      messageId: 'answer-x',
      flush: okFlush('Saved: vegetarian.\nmore', flushCalls as never[]),
      summarize: okSummarize(sumCalls),
    });
    assert.equal(r.status, 'done');
    if (r.status !== 'done') return;
    assert.equal(r.compaction.saved, 'Saved: vegetarian.');
    assert.equal(r.compaction.summary, 'summary 1');
    // flush 0.001 + summary (1000 * 1 + 100 * 5) / 1e6
    assert.equal(r.compaction.cost, 0.0025);
    assert.equal(r.compaction.inputTokens, 1_100);
    const f = flushCalls[0]!;
    assert.equal(f.messageId, 'answer-x');
    assert.equal(f.messages.at(-1)?.content, c.FLUSH_INSTRUCTION);
    assert.ok(!f.messages.some((m) => String(m.content).includes('m28 ')));
    assert.ok(sumCalls[0]!.prompt.includes('m0 '));
    assert.ok(!sumCalls[0]!.prompt.includes('m29 '));

    // The next compaction folds the previous summary in and starts after its cutoff.
    await conversation(agent.id, 20, 400, 30);
    const sum2: { prompt: string }[] = [];
    const r2 = await c.compact(agent, { mode: 'manual', signal: new AbortController().signal, flush: okFlush(), summarize: okSummarize(sum2) });
    assert.equal(r2.status, 'done');
    assert.match(sum2[0]!.prompt, /<earlier-summary>\nsummary 1\n<\/earlier-summary>/);
    assert.ok(!sum2[0]!.prompt.includes('m0 '));
    const latest = await c.latestCompaction(agent.id);
    const kept = await c.activeHistory(agent.id, latest);
    assert.deepEqual(kept.map((m) => m.id), [46, 47, 48, 49].map((i) => `${agent.id}-${i}`));
  });

  test('a history over half the window is summarized in chunks; a huge message is cut', async () => {
    const agent = await makeAgent();
    await conversation(agent.id, 20, 2_000);
    await db.insert(messages).values({ id: `${agent.id}-huge`, agentId: agent.id, role: 'user', content: 'H'.repeat(50_000), createdAt: at(20) });
    await conversation(agent.id, 4, 10, 21);
    const calls: { prompt: string }[] = [];
    const r = await c.compact(agent, { mode: 'manual', signal: new AbortController().signal, flush: okFlush(), summarize: okSummarize(calls) });
    assert.equal(r.status, 'done');
    assert.ok(calls.length >= 4, `calls ${calls.length}`);
    // Each call fits in half the window (3,000 tokens ≈ 12,000 characters)
    for (const call of calls) assert.ok(call.prompt.length <= 12_000, `prompt ${call.prompt.length}`);
    // Each later chunk gets the running summary
    assert.match(calls[1]!.prompt, /<earlier-summary>\nsummary 1\n/);
    assert.ok(calls.some((x) => /more characters cut here; the full message is still searchable with search_history/.test(x.prompt)));
    assert.equal(r.status === 'done' && r.compaction.summary, `summary ${calls.length}`);
  });

  test('the flush is skipped when the history doesn\'t fit in 70% of the window', async () => {
    const agent = await makeAgent();
    await conversation(agent.id, 12, 4_000);
    const flushCalls: unknown[] = [];
    const r = await c.compact(agent, { mode: 'manual', signal: new AbortController().signal, flush: okFlush('x', flushCalls), summarize: okSummarize() });
    assert.equal(r.status, 'done');
    assert.equal(flushCalls.length, 0);
    assert.equal(r.status === 'done' && r.compaction.saved, null);
  });

  test('the saved note follows what the flush changed, not what it says', async () => {
    const agent = await makeAgent();
    await conversation(agent.id, 10);
    const flush = (text: string, changes: number): FlushFn => async () => ({ text, changes, cost: null, error: null, stopped: false });
    const r = await c.compact(agent, { mode: 'manual', signal: new AbortController().signal, flush: flush('nothing', 2), summarize: okSummarize() });
    assert.equal(r.status === 'done' && r.compaction.saved, '2 changes to memory');
    await conversation(agent.id, 10, 10, 10);
    const r2 = await c.compact(agent, { mode: 'manual', signal: new AbortController().signal, flush: flush('Saved: x.', 0), summarize: okSummarize() });
    assert.equal(r2.status === 'done' && r2.compaction.saved, 'nothing');
  });

  test('too little to summarize', async () => {
    const agent = await makeAgent();
    await conversation(agent.id, 4);
    const r = await c.compact(agent, { mode: 'manual', signal: new AbortController().signal, flush: okFlush(), summarize: okSummarize() });
    assert.deepEqual(r, { status: 'nothing' });
  });

  test('stop during the flush or the summary writes no row', async () => {
    const agent = await makeAgent();
    await conversation(agent.id, 10);
    const ac = new AbortController();
    const r = await c.compact(agent, {
      mode: 'manual',
      signal: ac.signal,
      flush: async () => {
        ac.abort();
        return { text: '', changes: 0, cost: null, error: null, stopped: true };
      },
      summarize: okSummarize(),
    });
    assert.deepEqual(r, { status: 'stopped', cost: null });
    const ac2 = new AbortController();
    const r2 = await c.compact(agent, {
      mode: 'manual',
      signal: ac2.signal,
      flush: okFlush(),
      summarize: async ({ signal }) => {
        ac2.abort();
        signal.throwIfAborted();
        return { text: 'never' };
      },
    });
    // The flush ran and is paid for, though no row records it.
    assert.deepEqual(r2, { status: 'stopped', cost: 0.001 });
    assert.equal((await db.select().from(compactions).where(eq(compactions.agentId, agent.id))).length, 0);
  });

  test('a failed model call is an error and writes no row', async () => {
    const agent = await makeAgent();
    await conversation(agent.id, 10);
    const r = await c.compact(agent, {
      mode: 'manual',
      signal: new AbortController().signal,
      flush: okFlush(),
      summarize: async () => {
        throw new Error('overloaded');
      },
    });
    assert.deepEqual(r, { status: 'error', error: 'overloaded', cost: 0.001 });
    const r2 = await c.compact(agent, {
      mode: 'manual',
      signal: new AbortController().signal,
      flush: async () => ({ text: '', changes: 0, cost: null, error: 'network down', stopped: false }),
      summarize: okSummarize(),
    });
    assert.deepEqual(r2, { status: 'error', error: 'network down', cost: null });
    assert.equal((await db.select().from(compactions).where(eq(compactions.agentId, agent.id))).length, 0);
  });

  test('needsCompaction uses the trigger', async () => {
    const agent = await makeAgent('big');
    const h = [row('u', 'user', 'q', 0), row('a', 'assistant', 'a', 1, { contextTokens: 99_000, outputTokens: 500 }), row('u2', 'user', 'x'.repeat(6_000), 2)];
    assert.equal(c.needsCompaction(agent, h, undefined, new Map(), 0), true); // over the 100k cap, far under 70% of 1M
    const small = [row('u', 'user', 'q', 0), row('a', 'assistant', 'a', 1, { contextTokens: 90_000, outputTokens: 500 }), row('u2', 'user', 'q', 2)];
    assert.equal(c.needsCompaction(agent, small, undefined, new Map(), 0), false);
  });
});
