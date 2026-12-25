import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSttValue, sttOptions, sttValue } from './sttOptions';

const providers = [
  { id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-4o-transcribe', name: 'GPT-4o Transcribe', priced: true }] },
  { id: 'elevenlabs', name: 'ElevenLabs', models: [{ id: 'scribe_v3', name: 'Scribe v3', priced: false }] },
];
const none = { provider: null, model: null };

test('options are grouped by provider with Provider · Model labels', () => {
  const o = sttOptions(providers, none);
  assert.deepEqual(o.groups.map((g) => g.provider), ['OpenAI', 'ElevenLabs']);
  assert.equal(o.groups[0].options[0].label, 'OpenAI · GPT-4o Transcribe');
  assert.equal(o.hidden, false);
  assert.equal(o.unavailable, false);
});

test('a saved pair that is offered is not listed twice', () => {
  const o = sttOptions(providers, { provider: 'openai', model: 'gpt-4o-transcribe' });
  assert.equal(o.groups.flatMap((g) => g.options).length, 2);
});

test('a saved pair that is no longer offered is listed as unavailable', () => {
  const o = sttOptions(providers, { provider: 'gone', model: 'x' });
  assert.equal(o.unavailable, true);
  const last = o.groups.at(-1)!.options[0];
  assert.match(last.label, /\(unavailable\)/);
  assert.deepEqual(parseSttValue(last.value), { sttProvider: 'gone', sttModel: 'x' });
});

test('hidden only when nothing is offered and nothing is saved', () => {
  assert.equal(sttOptions([], none).hidden, true);
  assert.equal(sttOptions([], { provider: 'gone', model: 'x' }).hidden, false);
});

test('Off is the empty value and a half pair counts as Off', () => {
  assert.equal(sttValue(null, null), '');
  assert.equal(sttValue('openai', null), '');
  assert.deepEqual(parseSttValue(''), { sttProvider: null, sttModel: null });
});
