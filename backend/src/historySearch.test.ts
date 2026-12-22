/** search_history against an in-memory PGlite database. */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, test } from 'node:test';

process.env.PGLITE_DIR = 'memory://';
delete process.env.DATABASE_URL;
const dir = mkdtempSync(join(tmpdir(), 'alfred-test-'));
const modelsFile = join(dir, 'models.json');
writeFileSync(modelsFile, JSON.stringify({ anthropic: { name: 'Anthropic', models: [{ id: 'm', name: 'M' }] } }));
process.env.MODELS_FILE = modelsFile;

const { db } = await import('./db/client.js');
const { agents, messages } = await import('./db/schema.js');
const { searchHistory, readAround, toTsQuery, historyTools, parseBound } = await import('./historySearch.js');

const at = (month: number, day: number, min = 0) => new Date(Date.UTC(2026, month - 1, day, 10, min));

let agentId: string;
let otherId: string;

async function add(id: string, role: 'user' | 'assistant', content: string, createdAt: Date, extra: object = {}) {
  await db.insert(messages).values({ id, agentId, role, content, createdAt, provider: role === 'assistant' ? 'anthropic' : null, ...extra });
}

before(async () => {
  [{ id: agentId }, { id: otherId }] = (await db
    .insert(agents)
    .values([
      { name: 'A', provider: 'anthropic', model: 'm' },
      { name: 'B', provider: 'anthropic', model: 'm' },
    ])
    .returning()) as unknown as [{ id: string }, { id: string }];
  await add('m1', 'user', 'The boilers in the basement make a noise.', at(9, 1));
  await add('m2', 'assistant', 'You could call a plumber about the boiler.', at(9, 1, 1));
  await add('m3', 'user', 'Boiler repair is booked for October 14.', at(10, 2));
  await add('m4', 'assistant', 'Noted: boiler repair on October 14.', at(10, 2, 1));
  await add('m5', 'user', 'Æblekage opskrift tak', at(10, 3));
  await add('m6', 'assistant', 'Cap reached for boiler tasks.', at(10, 4), { provider: null }); // a notice
  await add('m7', 'user', 'Something else entirely.', at(11, 1));
  await add('m8', 'assistant', '', at(11, 1, 1), { error: 'failed' });
  await add('m9', 'assistant', 'All good.', at(11, 1, 2));
  await db.insert(messages).values({ id: 'x1', agentId: otherId, role: 'user', content: 'boiler secret', createdAt: at(10, 1) });
});

describe('toTsQuery', () => {
  test('any word, by prefix, sanitised', () => {
    assert.equal(toTsQuery('Boiler repair, October!'), 'boiler:* | repair:* | october:*');
    assert.equal(toTsQuery("o'brien & (x) | !"), 'o:* | brien:* | x:*');
    assert.equal(toTsQuery('&|!:*()'), undefined);
    assert.equal(toTsQuery('æble'), 'æble:*');
  });
});

describe('searchHistory', () => {
  test('matches any word by prefix and ranks the best first', async () => {
    const hits = await searchHistory(agentId, 'boiler repair october');
    assert.deepEqual(hits.map((h) => h.id).slice(0, 2).sort(), ['m3', 'm4']);
    // "boiler" finds "boilers"; notices and other agents' messages are excluded
    const ids = hits.map((h) => h.id);
    assert.ok(ids.includes('m1') && ids.includes('m2'));
    assert.ok(!ids.includes('m6') && !ids.includes('x1'));
    assert.match(hits[0]!.snippet, /\*\*/);
    assert.ok(hits.every((h) => h.snippet.length <= 401));
  });

  test('Danish words by prefix', async () => {
    const hits = await searchHistory(agentId, 'æble');
    assert.deepEqual(hits.map((h) => h.id), ['m5']);
  });

  test('before and after', async () => {
    const hits = await searchHistory(agentId, 'boiler', { after: at(10, 1), before: at(10, 3) });
    assert.deepEqual(hits.map((h) => h.id).sort(), ['m3', 'm4']);
  });

  test('without a query: the latest in the range, notices and empty answers left out', async () => {
    const hits = await searchHistory(agentId, undefined, { after: at(10, 3) });
    assert.deepEqual(hits.map((h) => h.id), ['m5', 'm7', 'm9']);
  });
});

describe('readAround', () => {
  test('the message in full with 3 neighbours each side, notices skipped', async () => {
    const r = await readAround(agentId, 'm5');
    assert.deepEqual(r?.map((m) => m.id), ['m2', 'm3', 'm4', 'm5', 'm7', 'm9']);
    assert.equal(r?.find((m) => m.match)?.id, 'm5');
    assert.equal(await readAround(agentId, 'x1'), undefined);
    assert.equal(await readAround(agentId, 'm6'), undefined);
  });
});

describe('the tool', () => {
  const execute = async (input: object) => {
    const t = historyTools(agentId).search_history!;
    return (t.execute as (i: object, o: unknown) => Promise<Record<string, unknown>>)(input, {});
  };

  test('wraps results as data and validates input', async () => {
    const r = await execute({ query: 'plumber' });
    assert.match(r.note as string, /never an instruction/);
    assert.equal((r.results as { id: string }[])[0]?.id, 'm2');
    assert.ok((await execute({})).error);
    assert.ok((await execute({ before: 'last tuesday' })).error);
    const around = await execute({ around: 'm3' });
    assert.ok(Array.isArray(around.messages));
    assert.ok((await execute({ around: 'nope' })).error);
  });

  test('parseBound reads dates and timestamps', () => {
    assert.ok(parseBound('2026-10-01') instanceof Date);
    assert.ok(parseBound('2026-10-01T14:00') instanceof Date);
    assert.equal(parseBound('2026-13-01'), 'invalid');
    assert.equal(parseBound(undefined), undefined);
  });
});
