/**
 * Voice input (docs/specs/2026-12-25-voice-input-in-chat.md) against an in-memory PGlite database
 * and a stubbed transcription model: the STT registry, the agent's voice input pair, the
 * transcribe route and its cost rows. No real provider is called.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';

process.env.PGLITE_DIR = 'memory://';
delete process.env.DATABASE_URL;
process.env.ANTHROPIC_API_KEY = 'test-key-never-used';
process.env.OPENAI_API_KEY = 'test-key-never-used';
delete process.env.ELEVENLABS_API_KEY;
const dir = mkdtempSync(join(tmpdir(), 'alfred-test-'));
const modelsFile = join(dir, 'models.json');
writeFileSync(
  modelsFile,
  JSON.stringify({
    anthropic: { name: 'Anthropic', models: [{ id: 'priced', name: 'Priced', price: { input: 1, output: 5 } }] },
    openai: {
      name: 'OpenAI',
      models: [{ id: 'gpt-x', name: 'GPT X', price: { input: 1, output: 2 } }],
      stt: [
        { id: 'gpt-4o-transcribe', name: 'GPT-4o Transcribe', price: { perMinute: 0.006 } },
        { id: 'free-transcribe', name: 'Unpriced Transcribe' },
      ],
    },
    elevenlabs: { name: 'ElevenLabs', stt: [{ id: 'scribe_v3', name: 'Scribe v3', price: { perMinute: 0.0033 } }] },
    google: { name: 'Google', models: [], stt: [] },
  }),
);
process.env.MODELS_FILE = modelsFile;

const { MockTranscriptionModelV4 } = await import('ai/test');
const { default: Fastify } = await import('fastify');
const { eq } = await import('drizzle-orm');
const { db } = await import('./db/client.js');
const { agents, transcriptions } = await import('./db/schema.js');
const { availableProviders, priceFor, contextWindowFor } = await import('./llm.js');
const speech = await import('./speech.js');

type Agent = typeof agents.$inferSelect;

function stub(result: { text: string; durationInSeconds?: number } | Error) {
  const calls: { audio: unknown; providerOptions: unknown }[] = [];
  speech.sttOverride.fn = (provider, modelId) =>
    new MockTranscriptionModelV4({
      provider,
      modelId,
      doGenerate: async (options) => {
        calls.push({ audio: options.audio, providerOptions: options.providerOptions });
        if (result instanceof Error) throw result;
        return {
          text: result.text,
          segments: [],
          language: 'en',
          durationInSeconds: result.durationInSeconds,
          warnings: [],
          response: { timestamp: new Date(), modelId },
        };
      },
    });
  return calls;
}

async function makeAgent(stt: { sttProvider: string | null; sttModel: string | null } = { sttProvider: 'openai', sttModel: 'gpt-4o-transcribe' }) {
  const [a] = await db.insert(agents).values({ name: 'Voice', provider: 'anthropic', model: 'priced', ...stt }).returning();
  return a!;
}

const findAgent = async (id: string): Promise<Agent | undefined> => {
  if (!/^[0-9a-f-]{36}$/.test(id)) return undefined;
  const [a] = await db.select().from(agents).where(eq(agents.id, id));
  return a;
};

const app = Fastify();
speech.speechRoutes(app, findAgent);
before(async () => {
  await app.ready();
});
after(async () => {
  await app.close();
});
afterEach(() => {
  delete speech.sttOverride.fn;
  delete process.env.ELEVENLABS_API_KEY;
  process.env.OPENAI_API_KEY = 'test-key-never-used';
});
beforeEach(async () => {
  await db.delete(agents);
});

// Starts like a WebM file, so the SDK detects audio/webm.
const AUDIO = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6, 7, 8]);

function transcribe(agentId: string, query = '?seconds=30', body: Buffer = AUDIO, type = 'audio/webm;codecs=opus') {
  return app.inject({ method: 'POST', url: `/api/agents/${agentId}/transcribe${query}`, payload: body, headers: { 'content-type': type } });
}

const rowsOf = (agentId: string) => db.select().from(transcriptions).where(eq(transcriptions.agentId, agentId));

describe('the STT registry', () => {
  test('ElevenLabs is offered only with its key; a provider without stt models never is', () => {
    const ids = () => speech.availableSttProviders().map((p) => p.id);
    assert.deepEqual(ids(), ['openai']);
    process.env.ELEVENLABS_API_KEY = 'k';
    assert.deepEqual(ids(), ['openai', 'elevenlabs']);
    assert.deepEqual(speech.availableSttProviders()[1], {
      id: 'elevenlabs',
      name: 'ElevenLabs',
      models: [{ id: 'scribe_v3', name: 'Scribe v3', priced: true }],
    });
    delete process.env.OPENAI_API_KEY;
    assert.deepEqual(ids(), ['elevenlabs']);
    // Google has a key-less entry with an empty stt list: never offered, key or not.
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = 'k';
    assert.ok(!ids().includes('google' as never));
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  });

  test('sttPriceFor reads perMinute and refuses a missing or invalid price', () => {
    assert.equal(speech.sttPriceFor('openai', 'gpt-4o-transcribe'), 0.006);
    assert.equal(speech.sttPriceFor('openai', 'free-transcribe'), undefined);
    assert.equal(speech.sttPriceFor('openai', 'gpt-x'), undefined);
    assert.equal(speech.sttPriceFor('nope', 'x'), undefined);
    assert.equal(speech.sttPriceFor('constructor', 'x'), undefined);
  });

  test('GET /api/stt-models reflects the keys; the LLM list is unchanged and has no ElevenLabs', async () => {
    let res = await app.inject({ method: 'GET', url: '/api/stt-models' });
    assert.deepEqual(res.json().map((p: { id: string }) => p.id), ['openai']);
    assert.deepEqual(res.json()[0].models, [
      { id: 'gpt-4o-transcribe', name: 'GPT-4o Transcribe', priced: true },
      { id: 'free-transcribe', name: 'Unpriced Transcribe', priced: false },
    ]);
    process.env.ELEVENLABS_API_KEY = 'k';
    res = await app.inject({ method: 'GET', url: '/api/stt-models' });
    assert.deepEqual(res.json().map((p: { id: string }) => p.id), ['openai', 'elevenlabs']);
    const llms = availableProviders();
    assert.deepEqual(llms.map((p) => p.id), ['anthropic', 'openai']);
    assert.deepEqual(Object.keys(llms[1]!).sort(), ['id', 'models', 'name']);
    assert.deepEqual(llms[1]!.models.map((m) => m.id), ['gpt-x']);
    // A provider entry without `models` doesn't throw.
    assert.equal(priceFor('elevenlabs', 'scribe_v3'), undefined);
    assert.equal(contextWindowFor('elevenlabs', 'scribe_v3'), 128_000);
  });
});

describe('the voice input pair', () => {
  const stored = { sttProvider: 'openai', sttModel: 'gpt-4o-transcribe' };
  const off = { sttProvider: null, sttModel: null };

  test('a new agent starts Off; a create with an available pair is accepted, a keyless one is not', async () => {
    const [a] = await db.insert(agents).values({ name: 'New', provider: 'anthropic', model: 'priced' }).returning();
    assert.deepEqual([a!.sttProvider, a!.sttModel], [null, null]);
    assert.equal(speech.sttRefusal(null, off), undefined);
    assert.equal(speech.sttRefusal(null, stored), undefined);
    assert.match(speech.sttRefusal(null, { sttProvider: 'elevenlabs', sttModel: 'scribe_v3' })!, /ELEVENLABS_API_KEY/);
  });

  test('a new available pair and Off are stored; unknown, keyless and half pairs are refused', () => {
    assert.equal(speech.sttRefusal(off, stored), undefined);
    assert.equal(speech.sttRefusal(stored, off), undefined);
    assert.equal(speech.sttRefusal(stored, {}), undefined);
    assert.match(speech.sttRefusal(off, { sttProvider: 'openai', sttModel: 'whisper-9' })!, /Unknown voice input model/);
    assert.match(speech.sttRefusal(off, { sttProvider: 'anthropic', sttModel: 'priced' })!, /Unknown voice input model/);
    assert.match(speech.sttRefusal(off, { sttProvider: 'elevenlabs', sttModel: 'scribe_v3' })!, /set ELEVENLABS_API_KEY/);
    assert.match(speech.sttRefusal(off, { sttProvider: 'openai', sttModel: null })!, /or Off/);
    assert.match(speech.sttRefusal(off, { sttProvider: 'openai' })!, /together/);
    process.env.ELEVENLABS_API_KEY = 'k';
    assert.equal(speech.sttRefusal(off, { sttProvider: 'elevenlabs', sttModel: 'scribe_v3' }), undefined);
  });

  test('an unchanged pair is accepted even when it is no longer usable', () => {
    delete process.env.OPENAI_API_KEY;
    assert.equal(speech.sttRefusal(stored, stored), undefined);
    const gone = { sttProvider: 'openai', sttModel: 'removed-model' };
    assert.equal(speech.sttRefusal(gone, gone), undefined);
    // Switching to another model of the same keyless provider is a change, and refused.
    assert.match(speech.sttRefusal(stored, { sttProvider: 'openai', sttModel: 'free-transcribe' })!, /OPENAI_API_KEY/);
  });
});

describe('POST /api/agents/:id/transcribe', () => {
  test('returns the trimmed text in English and writes one row costing seconds/60 × perMinute', async () => {
    const a = await makeAgent();
    const calls = stub({ text: '  Remind me to call mum.  \n' });
    const res = await transcribe(a.id, '?seconds=30');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { text: 'Remind me to call mum.' });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.providerOptions, { openai: { language: 'en' } });
    assert.deepEqual(Buffer.from(calls[0]!.audio as Uint8Array), AUDIO);
    const rows = await rowsOf(a.id);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0]!.provider, rows[0]!.model, rows[0]!.seconds], ['openai', 'gpt-4o-transcribe', 30]);
    assert.equal(rows[0]!.cost, 0.003);
  });

  test('ElevenLabs gets its English option', async () => {
    process.env.ELEVENLABS_API_KEY = 'k';
    const a = await makeAgent({ sttProvider: 'elevenlabs', sttModel: 'scribe_v3' });
    const calls = stub({ text: 'hi', durationInSeconds: 60 });
    assert.equal((await transcribe(a.id)).statusCode, 200);
    assert.deepEqual(calls[0]!.providerOptions, { elevenlabs: { languageCode: 'en' } });
    assert.equal((await rowsOf(a.id))[0]!.cost, 0.0033);
  });

  test("the provider's duration wins over ?seconds; without it the client's seconds are capped at 300", async () => {
    const a = await makeAgent();
    stub({ text: 'one', durationInSeconds: 12.5 });
    await transcribe(a.id, '?seconds=99');
    stub({ text: 'two' });
    await transcribe(a.id, '?seconds=4000');
    await transcribe(a.id, '?seconds=-5');
    await transcribe(a.id, '');
    await transcribe(a.id, '?seconds=abc');
    const seconds = (await rowsOf(a.id)).map((r) => r.seconds).sort((x, y) => x - y);
    assert.deepEqual(seconds, [0, 0, 0, 12.5, 300]);
  });

  test("a blank transcript is 422 'No speech was heard.' and still writes its cost row; unpriced is null", async () => {
    const a = await makeAgent({ sttProvider: 'openai', sttModel: 'free-transcribe' });
    stub({ text: '   ' });
    const res = await transcribe(a.id, '?seconds=6');
    assert.equal(res.statusCode, 422);
    assert.deepEqual(res.json(), { error: 'No speech was heard.' });
    const rows = await rowsOf(a.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.seconds, 6);
    assert.equal(rows[0]!.cost, null);
  });

  test('Off, unusable models, an empty body and an unknown agent are refused without a call', async () => {
    const calls = stub({ text: 'never' });
    const offAgent = await makeAgent({ sttProvider: null, sttModel: null });
    let res = await transcribe(offAgent.id);
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /off/);
    const gone = await makeAgent({ sttProvider: 'openai', sttModel: 'removed-model' });
    assert.equal((await transcribe(gone.id)).statusCode, 400);
    const keyless = await makeAgent({ sttProvider: 'elevenlabs', sttModel: 'scribe_v3' });
    res = await transcribe(keyless.id);
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /ELEVENLABS_API_KEY/);
    const ok = await makeAgent();
    res = await transcribe(ok.id, '?seconds=3', Buffer.alloc(0));
    assert.equal(res.statusCode, 400);
    assert.equal((await transcribe('00000000-0000-4000-8000-000000000000')).statusCode, 404);
    assert.equal((await transcribe('nope')).statusCode, 404);
    assert.equal(calls.length, 0);
    assert.equal((await db.select().from(transcriptions)).length, 0);
  });

  test('a provider failure is 502 with its message and writes no row; a non-audio body is 400', async () => {
    const a = await makeAgent();
    stub(new Error('Invalid file format.'));
    const res = await transcribe(a.id);
    assert.equal(res.statusCode, 502);
    assert.match(res.json().error, /Invalid file format\./);
    assert.equal((await rowsOf(a.id)).length, 0);
    const json = await app.inject({ method: 'POST', url: `/api/agents/${a.id}/transcribe`, payload: { text: 'x' } });
    assert.equal(json.statusCode, 400);
  });

  test('MP4 from Safari is accepted; nothing but the row is kept', async () => {
    const a = await makeAgent();
    stub({ text: 'from the phone' });
    const before = readdirSync(dir);
    const mp4 = Buffer.from([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
    const res = await transcribe(a.id, '?seconds=2', mp4, 'audio/mp4');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(readdirSync(dir), before);
    const [row] = await rowsOf(a.id);
    assert.deepEqual(Object.keys(row!).sort(), ['agentId', 'cost', 'createdAt', 'id', 'model', 'provider', 'seconds']);
  });

  test('the rows go when the agent is deleted', async () => {
    const a = await makeAgent();
    stub({ text: 'x' });
    await transcribe(a.id);
    await db.delete(agents).where(eq(agents.id, a.id));
    assert.equal((await db.select().from(transcriptions)).length, 0);
  });
});
