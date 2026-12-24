import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentViews } from './agentViews';

const agent = { id: 'a1' };
const names = (items: ReturnType<typeof agentViews>) => items.map((v) => v.view);

test('lists Chat, Tasks, Memory and Settings in order, with their links', () => {
  const views = agentViews(agent, undefined, false, 'chat');
  assert.deepEqual(names(views), ['chat', 'tasks', 'memory', 'settings']);
  assert.deepEqual(
    views.map((v) => v.href),
    ['#/a/a1', '#/a/a1/tasks', '#/a/a1/memory', '#/a/a1/settings'],
  );
});

test('includes Browser only while the browser is on or on the Browser view', () => {
  assert.deepEqual(names(agentViews(agent, 0, true, 'chat')), ['chat', 'tasks', 'memory', 'browser', 'settings']);
  assert.deepEqual(names(agentViews(agent, 0, false, 'browser')), ['chat', 'tasks', 'memory', 'browser', 'settings']);
  assert.ok(!names(agentViews(agent, 0, false, 'settings')).includes('browser'));
});

test('puts the active tasks as the Tasks count, and none at 0', () => {
  assert.equal(agentViews(agent, 3, false, 'chat').find((v) => v.view === 'tasks')?.count, 3);
  assert.equal(agentViews(agent, 0, false, 'chat').find((v) => v.view === 'tasks')?.count, undefined);
  assert.equal(agentViews(agent, undefined, false, 'chat').find((v) => v.view === 'tasks')?.count, undefined);
  assert.ok(agentViews(agent, 3, false, 'chat').every((v) => v.view === 'tasks' || v.count === undefined));
});

test('marks exactly the current view', () => {
  for (const view of ['chat', 'tasks', 'memory', 'browser', 'settings']) {
    const current = agentViews(agent, 1, true, view).filter((v) => v.current);
    assert.deepEqual(names(current), [view]);
  }
});

test('puts Screening between Memory and Settings, only while screening is on or on its own view', () => {
  assert.deepEqual(names(agentViews(agent, 0, false, 'chat', { on: true })), ['chat', 'tasks', 'memory', 'screening', 'settings']);
  assert.deepEqual(names(agentViews(agent, 0, true, 'chat', { on: true })), ['chat', 'tasks', 'memory', 'browser', 'screening', 'settings']);
  assert.deepEqual(names(agentViews(agent, 0, false, 'screening', { on: false })), ['chat', 'tasks', 'memory', 'screening', 'settings']);
  assert.ok(!names(agentViews(agent, 0, false, 'chat', { on: false })).includes('screening'));
  assert.ok(!names(agentViews(agent, 0, false, 'chat')).includes('screening'));
});

test('the Screening count is the pending flags, and none at 0', () => {
  const count = (pending?: number) =>
    agentViews(agent, 0, false, 'chat', { on: true, pendingFlags: pending }).find((v) => v.view === 'screening')?.count;
  assert.equal(count(2), 2);
  assert.equal(count(0), undefined);
  assert.equal(count(undefined), undefined);
});
