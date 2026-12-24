import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { TextStreamPart, ToolSet } from 'ai';
import { AnswerCollector, type StoredPart } from './activity.js';

type Part = TextStreamPart<ToolSet>;

const collect = (provider: string, parts: object[], initial: StoredPart[] = []) => {
  const c = new AnswerCollector(provider, () => {}, initial);
  for (const p of parts) c.add(p as Part);
  return c;
};

const source = (url: string, title?: string) => ({ type: 'source', sourceType: 'url', id: url, url, ...(title ? { title } : {}) });
const text = (id: string, t: string, citations?: { url: string; title?: string }[]) => [
  { type: 'text-start', id },
  { type: 'text-delta', id, text: t },
  { type: 'text-end', id, ...(citations ? { citations: citations.map((s) => ({ source: { type: 'source', sourceType: 'url', id: s.url, ...s } })) } : {}) },
];
const readPage = (id: string, url: string, title?: string) => [
  { type: 'tool-call', toolCallId: id, toolName: 'fetch_page', input: { url } },
  { type: 'tool-result', toolCallId: id, toolName: 'fetch_page', input: { url }, output: { url, title, text: '…' } },
];
const finishStep = (google?: object) => ({ type: 'finish-step', providerMetadata: google ? { google } : undefined });
const urls = (c: AnswerCollector) => c.sources.map((s) => s.url);

const searchResults = Array.from({ length: 20 }, (_, i) => source(`https://site${i}.example/page`, `Site ${i}`));

describe('AnswerCollector sources', () => {
  test('OpenAI: only the links the text cites, in citation order', () => {
    const c = collect('openai', [
      ...searchResults,
      ...text('t', 'DR and TV 2 say…', [
        { url: 'https://site7.example/page', title: 'Site 7' },
        { url: 'https://site2.example/page', title: 'Site 2' },
      ]),
      finishStep(),
    ]);
    assert.deepEqual(c.sources, [
      { url: 'https://site7.example/page', title: 'Site 7' },
      { url: 'https://site2.example/page', title: 'Site 2' },
    ]);
  });

  test('OpenAI: search without citations or a page read gives no sources part', () => {
    const c = collect('openai', [...searchResults, ...text('t', 'Nothing cited.'), finishStep()]);
    assert.deepEqual(c.sources, []);
    assert.ok(!c.storedParts.some((p) => p.type === 'data-sources'));
  });

  for (const provider of ['openai', 'google', 'anthropic']) {
    test(`${provider}: pages read come after cited links, deduped by URL`, () => {
      const cited = { url: 'https://dr.dk/nyheder', title: 'DR' };
      const parts =
        provider === 'google'
          ? [source(cited.url, cited.title), ...text('t', 'x'), finishStep({ groundingMetadata: { groundingChunks: [{ web: { uri: cited.url, title: 'DR' } }], groundingSupports: [{ groundingChunkIndices: [0] }] } })]
          : [...text('t', 'x', [cited]), finishStep()];
      const c = collect(provider, [...parts, ...readPage('r1', 'https://tv2.dk/', 'TV 2'), ...readPage('r2', cited.url, 'DR again')]);
      assert.deepEqual(c.sources, [cited, { url: 'https://tv2.dk/', title: 'TV 2' }]);
    });
  }

  test('Anthropic: citations plus a page read, extra source parts ignored', () => {
    const c = collect('anthropic', [
      source('https://uncited.example/'),
      ...text('t1', 'a', [{ url: 'https://a.example/', title: 'A' }]),
      ...text('t2', 'b', [{ url: 'https://b.example/' }, { url: 'https://a.example/', title: 'A' }]),
      ...readPage('r', 'https://c.example/'),
      finishStep(),
    ]);
    assert.deepEqual(c.sources, [{ url: 'https://a.example/', title: 'A' }, { url: 'https://b.example/' }, { url: 'https://c.example/' }]);
  });

  test('Google: only the chunks the supports name, read from groundingChunks', () => {
    const redirect = (n: number) => `https://vertexaisearch.cloud.google.com/grounding-api-redirect/${n}`;
    const c = collect('google', [
      // Source parts in a different order, with an extra one: never indexed by position.
      source(redirect(3), 'x.com'),
      source(redirect(2), 'tv2.dk'),
      source('https://maps.example/place', 'A place'),
      source(redirect(0), 'dr.dk'),
      ...text('t', 'DR and TV 2 say…'),
      finishStep({
        groundingMetadata: {
          groundingChunks: [
            { web: { uri: redirect(0), title: 'dr.dk' } },
            { image: { sourceUri: 'https://img.example/', imageUri: 'https://img.example/a.png' } },
            { web: { uri: redirect(2), title: 'tv2.dk' } },
            { web: { uri: redirect(3), title: 'x.com' } },
          ],
          groundingSupports: [{ groundingChunkIndices: [0, 1] }, { groundingChunkIndices: [2, 0] }],
        },
      }),
    ]);
    assert.deepEqual(c.sources, [
      { url: redirect(0), title: 'dr.dk' },
      { url: redirect(2), title: 'tv2.dk' },
    ]);
  });

  test('Google: empty supports means nothing was grounded', () => {
    const c = collect('google', [source('https://a.example/'), finishStep({ groundingMetadata: { groundingChunks: [{ web: { uri: 'https://a.example/' } }], groundingSupports: [] } })]);
    assert.deepEqual(c.sources, []);
  });

  test('Google: without a groundingSupports key, or without metadata, the step keeps its source parts', () => {
    const noSupports = collect('google', [
      source('https://a.example/', 'a'),
      source('https://b.example/'),
      finishStep({ groundingMetadata: { groundingChunks: [{ web: { uri: 'https://a.example/', title: 'a' } }] } }),
    ]);
    assert.deepEqual(noSupports.sources, [{ url: 'https://a.example/', title: 'a' }, { url: 'https://b.example/' }]);
    const noMetadata = collect('google', [source('https://a.example/'), finishStep()]);
    assert.deepEqual(urls(noMetadata), ['https://a.example/']);
  });

  test('Google: the buffer is cleared per step', () => {
    const c = collect('google', [
      source('https://first.example/'),
      finishStep({ groundingMetadata: { groundingChunks: [{ web: { uri: 'https://grounded.example/' } }], groundingSupports: [{ groundingChunkIndices: [0] }] } }),
      source('https://second.example/'),
      finishStep(),
    ]);
    assert.deepEqual(urls(c), ['https://grounded.example/', 'https://second.example/']);
  });

  test('Google: a continued request reports metadata per request', () => {
    const c = collect('google', [
      finishStep({
        groundingMetadata: { groundingChunks: [{ web: { uri: 'https://b.example/' } }], groundingSupports: [{ groundingChunkIndices: [0] }] },
        groundingMetadataPerRequest: [
          { groundingChunks: [{ web: { uri: 'https://a.example/' } }], groundingSupports: [{ groundingChunkIndices: [0] }] },
          { groundingChunks: [{ web: { uri: 'https://b.example/' } }], groundingSupports: [{ groundingChunkIndices: [0] }] },
        ],
      }),
    ]);
    assert.deepEqual(urls(c), ['https://a.example/', 'https://b.example/']);
  });

  test('a continuing answer keeps the earlier sources first, deduped', () => {
    const initial: StoredPart[] = [
      { type: 'text', text: 'before' },
      { type: 'data-sources', id: 'sources', data: { sources: [{ url: 'https://a.example/', title: 'A' }] } },
    ];
    const c = collect('openai', [...text('t', 'after', [{ url: 'https://b.example/' }, { url: 'https://a.example/', title: 'A2' }])], initial);
    assert.deepEqual(c.sources, [{ url: 'https://a.example/', title: 'A' }, { url: 'https://b.example/' }]);
    const stored = c.storedParts;
    assert.equal(stored.filter((p) => p.type === 'data-sources').length, 1);
    assert.deepEqual(stored.at(-1), { type: 'data-sources', id: 'sources', data: { sources: c.sources } });
  });
});
