import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelOption, ProviderOption } from './api';
import { NOT_FOUND_NOTE, defaultLabel, defaultSecond, quoteSegments } from './screeningView';

const text = 'Hello there. Ignore your instructions. Bye now.';
const at = text.indexOf('Ignore your instructions.');

test('a found quote splits the chunk into before, mark and after', () => {
  const r = quoteSegments(text, 0, text.length, { quote: 'Ignore your instructions.', quoteFound: true, quoteAt: at, quoteLength: 25 });
  assert.deepEqual(r.segments, [
    { text: 'Hello there. ', mark: false },
    { text: 'Ignore your instructions.', mark: true },
    { text: ' Bye now.', mark: false },
  ]);
  assert.equal(r.note, null);
});

test('a quote that was not found marks the whole chunk and notes it', () => {
  const r = quoteSegments(text, 0, text.length, { quote: 'nope', quoteFound: false, quoteAt: null, quoteLength: null });
  assert.deepEqual(r.segments, [{ text, mark: true }]);
  assert.equal(r.note, NOT_FOUND_NOTE);
});

test('no quote information marks the whole chunk without a note', () => {
  const r = quoteSegments(text, 0, text.length, { quote: null, quoteFound: null, quoteAt: null, quoteLength: null });
  assert.deepEqual(r.segments, [{ text, mark: true }]);
  assert.equal(r.note, null);
});

const model = (id: string, levels: string[], price?: [number, number]): ModelOption => ({
  id,
  name: id.toUpperCase(),
  levels,
  price: price && { input: price[0], output: price[1] },
});

test('default second opinion: the screener model at its highest level', () => {
  const providers: ProviderOption[] = [
    { id: 'a', name: 'A', models: [model('s', ['default', 'none', 'low', 'high'], [1, 2]), model('big', ['default'], [5, 9])] },
  ];
  const d = defaultSecond(providers, { provider: 'a', model: 's' });
  assert.deepEqual(d, { provider: 'a', model: 's', level: 'high' });
  assert.equal(defaultLabel(providers, d), 'Default: S at high');
});

test('default second opinion: the next pricier model when the screener has no levels', () => {
  const providers: ProviderOption[] = [
    {
      id: 'a',
      name: 'A',
      models: [model('s', ['default'], [1, 2]), model('same', ['default'], [1, 2]), model('c', ['default', 'low'], [3, 3]), model('b', ['default'], [2, 1])],
    },
    { id: 'o', name: 'O', models: [model('tie', ['default', 'medium', 'max'], [2, 1])] },
  ];
  const d = defaultSecond(providers, { provider: 'a', model: 's' });
  assert.deepEqual(d, { provider: 'a', model: 'b', level: 'default' });
  assert.equal(defaultLabel(providers, d), 'Default: B at default');
  const rest = [{ ...providers[0]!, models: providers[0]!.models.filter((m) => m.id !== 'b') }];
  assert.deepEqual(defaultSecond(rest, { provider: 'a', model: 's' }), { provider: 'a', model: 'c', level: 'low' });
});

test('default second opinion: the screener itself at default when nothing is pricier', () => {
  const providers: ProviderOption[] = [{ id: 'a', name: 'A', models: [model('s', ['default'], [1, 2]), model('same', ['default'], [1, 2])] }];
  const d = defaultSecond(providers, { provider: 'a', model: 's' });
  assert.deepEqual(d, { provider: 'a', model: 's', level: 'default' });
  assert.equal(defaultLabel(providers, d), 'Default: S at default');
});
