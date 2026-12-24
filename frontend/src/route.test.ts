import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRoute } from './route';

test('a fourth segment under tasks is a task page', () => {
  assert.deepEqual(parseRoute('#/a/a1/tasks/t1'), { view: 'tasks', id: 'a1', taskId: 't1' });
});

test('the tasks list has no taskId', () => {
  assert.deepEqual(parseRoute('#/a/a1/tasks'), { view: 'tasks', id: 'a1' });
  assert.deepEqual(parseRoute('#/a/a1/tasks/'), { view: 'tasks', id: 'a1' });
});

test('a fourth segment under another view is ignored', () => {
  assert.deepEqual(parseRoute('#/a/a1/memory/x'), { view: 'memory', id: 'a1' });
  assert.deepEqual(parseRoute('#/a/a1/settings/x'), { view: 'settings', id: 'a1' });
});

test('the other forms still parse', () => {
  assert.deepEqual(parseRoute(''), { view: 'home' });
  assert.deepEqual(parseRoute('#/'), { view: 'home' });
  assert.deepEqual(parseRoute('#/new'), { view: 'new' });
  assert.deepEqual(parseRoute('#/approvals'), { view: 'approvals' });
  assert.deepEqual(parseRoute('#/usage'), { view: 'usage' });
  assert.deepEqual(parseRoute('#/a/a1'), { view: 'chat', id: 'a1' });
  assert.deepEqual(parseRoute('#/agents/a1'), { view: 'chat', id: 'a1' });
  assert.deepEqual(parseRoute('#/a/a1/browser'), { view: 'browser', id: 'a1' });
});

test('#/a/<id>/screening is the Screening view', () => {
  assert.deepEqual(parseRoute('#/a/a1/screening'), { view: 'screening', id: 'a1' });
  assert.deepEqual(parseRoute('#/agents/a1/screening/x'), { view: 'screening', id: 'a1' });
});

test('a second segment under approvals is an approval page', () => {
  assert.deepEqual(parseRoute('#/approvals/x1'), { view: 'approvals', approvalId: 'x1' });
});

test('the approvals inbox has no approvalId', () => {
  assert.deepEqual(parseRoute('#/approvals'), { view: 'approvals' });
  assert.deepEqual(parseRoute('#/approvals/'), { view: 'approvals' });
});
