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
