import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RunStatus, Schedule, TaskRun, TaskStatus } from './api';
import { taskActions } from './tasks';

const cron: Schedule = { type: 'cron', expr: '0 8 * * *' };
const once: Schedule = { type: 'once', at: '2026-12-25T08:00:00Z' };

function task(status: TaskStatus, opts: { schedule?: Schedule; run?: RunStatus; privateNotes?: boolean } = {}) {
  return {
    status,
    schedule: opts.schedule ?? cron,
    lastRun: opts.run ? ({ status: opts.run } as TaskRun) : null,
    privateNotes: opts.privateNotes,
  };
}

test('active and paused tasks offer Pause/Resume, Run now and Cancel', () => {
  for (const status of ['active', 'paused'] as const) {
    const a = taskActions(task(status));
    assert.equal(a.current, true);
    assert.equal(a.canPause, true);
    assert.equal(a.canRun, true);
    assert.equal(a.canCancel, true);
    assert.equal(a.runDisabled, false);
  }
});

test('a failed one-off can run again, but nothing else', () => {
  const a = taskActions(task('failed', { schedule: once }));
  assert.equal(a.canRun, true);
  assert.equal(a.canPause, false);
  assert.equal(a.canCancel, false);
  assert.equal(a.current, false);
});

test('a failed cron task, a cancelled task and a done task offer no Run now, Pause or Cancel', () => {
  for (const t of [task('failed'), task('cancelled'), task('done'), task('done', { schedule: once })]) {
    const a = taskActions(t);
    assert.equal(a.canRun, false);
    assert.equal(a.canPause, false);
    assert.equal(a.canCancel, false);
  }
});

test('Run now is disabled while the last run is running or waiting for approval', () => {
  assert.equal(taskActions(task('active', { run: 'running' })).runDisabled, true);
  assert.equal(taskActions(task('active', { run: 'running' })).running, true);
  assert.equal(taskActions(task('active', { run: 'awaiting_approval' })).runDisabled, true);
  assert.equal(taskActions(task('active', { run: 'awaiting_approval' })).waiting, true);
  for (const run of ['done', 'failed', 'stopped', 'skipped_budget'] as const) {
    assert.equal(taskActions(task('active', { run })).runDisabled, false);
  }
});

test('Unlock is offered only when the task is locked down', () => {
  assert.equal(taskActions(task('active', { privateNotes: true })).canUnlock, true);
  assert.equal(taskActions(task('cancelled', { privateNotes: true })).canUnlock, true);
  assert.equal(taskActions(task('active')).canUnlock, false);
  assert.equal(taskActions(task('active', { privateNotes: false })).canUnlock, false);
});
