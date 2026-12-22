import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { toModelMessages } from './history.js';

const at = (min: number) => new Date(Date.UTC(2026, 11, 22, 10, min));
const user = (content: string, min: number) => ({ role: 'user' as const, content, createdAt: at(min), sources: null, provider: null, taskId: null });
const answer = (content: string, min: number, extra: object = {}) => ({
  role: 'assistant' as const,
  content,
  createdAt: at(min),
  sources: null,
  provider: 'anthropic',
  taskId: null,
  ...extra,
});

const TASK = '11111111-1111-4111-8111-111111111111';
const titles = new Map([[TASK, 'Node LTS']]);

describe('toModelMessages', () => {
  test('labels task messages and notices', () => {
    const out = toModelMessages(
      [
        user('hi', 0),
        answer('hello', 1),
        answer('New LTS: v26', 2, { taskId: TASK }),
        user('ok', 3),
        answer('Cap reached.', 4, { provider: null }),
        user('?', 5),
        answer('Paused.', 6, { provider: null, taskId: TASK }),
      ],
      titles,
    );
    assert.equal(out[1]?.content, `hello\n\n[From task "Node LTS" (${TASK})]\nNew LTS: v26`);
    assert.equal(out[3]?.content, '[Alfred notice]\nCap reached.');
    assert.equal(out[5]?.content, `[Alfred notice about task "Node LTS" (${TASK})]\nPaused.`);
  });

  test('merges consecutive assistant messages so turns alternate', () => {
    const out = toModelMessages([user('q', 0), answer('n1', 1, { taskId: TASK }), answer('n2', 2, { taskId: TASK }), answer('a', 3)], titles);
    assert.deepEqual(
      out.map((m) => m.role),
      ['user', 'assistant'],
    );
    assert.match(out[1]?.content as string, /n1\n\n\[From task .*\]\nn2\n\na$/);
  });

  test('a notification between a question and its answer merges with the answer', () => {
    const out = toModelMessages([user('q', 0), answer('note', 1, { taskId: TASK }), answer('the answer', 2)], titles);
    assert.equal(out.length, 2);
  });

  test('history starting with an assistant message gets a user turn first', () => {
    const out = toModelMessages([answer('note', 1, { taskId: TASK }), user('q', 2)], titles);
    assert.deepEqual(
      out.map((m) => m.role),
      ['user', 'assistant', 'user'],
    );
  });

  test('skips empty failed answers, keeps the sources line, unknown task gets no label', () => {
    const out = toModelMessages(
      [user('q', 0), answer('', 1), answer('a', 2, { sources: [{ url: 'https://x.org' }] }), user('q2', 3), answer('b', 4, { taskId: 'gone' })],
      titles,
    );
    assert.equal(out.length, 4);
    assert.equal(out[1]?.content, 'a\n\n[Sources used: https://x.org]');
    assert.equal(out[3]?.content, 'b');
    assert.match(out[0]?.content as string, /^\[Sent .*\]\nq$/);
  });
});
