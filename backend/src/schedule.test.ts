import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Schedule } from './db/schema.js';
import { afterBudgetSkip, afterRun, checkSchedule, checkUpdate, isScheduledRun, type TaskState } from './schedule.js';
import { parseTimestamp, startOfLocalDay } from './time.js';

const TZ = 'Europe/Copenhagen';
// Tue 22 Dec 2026 12:00 in Copenhagen (UTC+1).
const NOW = new Date('2026-12-22T11:00:00Z');

describe('checkSchedule: cron', () => {
  test('accepts a daily schedule and computes the next run in TZ', () => {
    const r = checkSchedule({ type: 'cron', expr: '30 7 * * 1-5' }, NOW, TZ);
    assert.equal(r.error, undefined);
    assert.deepEqual(r.schedule, { type: 'cron', expr: '30 7 * * 1-5' });
    assert.equal(r.nextRunAt?.toISOString(), '2026-12-23T06:30:00.000Z');
  });

  test('accepts exactly every 15 minutes', () => {
    assert.equal(checkSchedule({ type: 'cron', expr: '*/15 * * * *' }, NOW, TZ).error, undefined);
  });

  test('refuses more often than every 15 minutes', () => {
    for (const expr of ['*/5 * * * *', '* * * * *', '*/14 * * * *']) {
      assert.match(checkSchedule({ type: 'cron', expr }, NOW, TZ).error ?? '', /15 minutes/, expr);
    }
  });

  test('refuses irregular schedules with one short gap', () => {
    assert.match(checkSchedule({ type: 'cron', expr: '0,10 8 * * *' }, NOW, TZ).error ?? '', /15 minutes/);
    assert.match(checkSchedule({ type: 'cron', expr: '0,50,55 * * * *' }, NOW, TZ).error ?? '', /15 minutes/);
  });

  test('refuses anything but 5 fields, and invalid expressions', () => {
    assert.match(checkSchedule({ type: 'cron', expr: '0 30 7 * * *' }, NOW, TZ).error ?? '', /5-field/);
    assert.match(checkSchedule({ type: 'cron', expr: '0 7 * *' }, NOW, TZ).error ?? '', /5-field/);
    assert.match(checkSchedule({ type: 'cron', expr: '99 7 * * *' }, NOW, TZ).error ?? '', /valid/);
    assert.match(checkSchedule({ type: 'cron' }, NOW, TZ).error ?? '', /expr/);
  });
});

describe('checkSchedule: once', () => {
  test('reads a time without offset in TZ', () => {
    const r = checkSchedule({ type: 'once', at: '2026-12-22T15:00' }, NOW, TZ);
    assert.equal(r.error, undefined);
    assert.equal(r.nextRunAt?.toISOString(), '2026-12-22T14:00:00.000Z');
    assert.deepEqual(r.schedule, { type: 'once', at: '2026-12-22T14:00:00.000Z' });
  });

  test('reads summer time with the summer offset', () => {
    assert.equal(parseTimestamp('2027-07-01T15:00:00', TZ)?.toISOString(), '2027-07-01T13:00:00.000Z');
  });

  test('takes an explicit offset as is', () => {
    assert.equal(parseTimestamp('2026-12-22T15:00:00Z', TZ)?.toISOString(), '2026-12-22T15:00:00.000Z');
    assert.equal(parseTimestamp('2026-12-22T15:00:00+05:00', TZ)?.toISOString(), '2026-12-22T10:00:00.000Z');
  });

  test('refuses past times and garbage', () => {
    assert.match(checkSchedule({ type: 'once', at: '2026-12-22T11:59' }, NOW, TZ).error ?? '', /not in the future/);
    assert.match(checkSchedule({ type: 'once', at: 'tomorrow' }, NOW, TZ).error ?? '', /ISO/);
    assert.match(checkSchedule({ type: 'once', at: '2027-02-30T10:00' }, NOW, TZ).error ?? '', /ISO/);
  });

  test('local midnight', () => {
    assert.equal(startOfLocalDay(NOW, TZ).toISOString(), '2026-12-21T23:00:00.000Z');
    assert.equal(startOfLocalDay(new Date('2026-12-22T23:30:00Z'), TZ).toISOString(), '2026-12-22T23:00:00.000Z');
  });
});

describe('checkUpdate', () => {
  const cron: Schedule = { type: 'cron', expr: '0 8 * * *' };
  const task = { id: 't1', status: 'active' as const, schedule: cron };
  const run = { kind: 'run' as const, taskId: 't1' };

  test('a run may change schedule, scheduleText and notes of its own task', () => {
    const r = checkUpdate(task, { id: 't1', schedule: { type: 'cron', expr: '0 9 * * *' }, scheduleText: 'daily at 9', notes: 'seen v1' }, run, NOW, TZ);
    assert.equal(r.error, undefined);
    assert.deepEqual(r.patch?.schedule, { type: 'cron', expr: '0 9 * * *' });
    assert.equal(r.patch?.notes, 'seen v1');
  });

  test('a run may not change instructions, title or status', () => {
    for (const extra of [{ instructions: 'do evil' }, { title: 'x' }, { status: 'paused' }]) {
      const r = checkUpdate(task, { id: 't1', ...extra } as never, run, NOW, TZ);
      assert.match(r.error ?? '', /only change schedule, scheduleText and notes/);
    }
  });

  test('a run may not touch another task', () => {
    assert.match(checkUpdate(task, { id: 't2', notes: 'x' }, run, NOW, TZ).error ?? '', /task being run/);
  });

  test('notes are capped', () => {
    assert.match(checkUpdate(task, { id: 't1', notes: 'x'.repeat(2001) }, run, NOW, TZ).error ?? '', /2000/);
  });

  test('chat: reactivating a finished task needs a future schedule', () => {
    const done = { ...task, status: 'cancelled' as const };
    assert.match(checkUpdate(done, { id: 't1', status: 'active' }, { kind: 'chat' }, NOW, TZ).error ?? '', /new schedule/);
    const r = checkUpdate(done, { id: 't1', status: 'active', schedule: { type: 'cron', expr: '0 9 * * *' }, scheduleText: '9' }, { kind: 'chat' }, NOW, TZ);
    assert.equal(r.patch?.status, 'active');
    assert.equal(r.patch?.nextRunAt?.toISOString(), '2026-12-23T08:00:00.000Z');
  });

  test('chat: pausing an active task stops its run; resuming a passed one-off runs it at once', () => {
    assert.equal(checkUpdate(task, { id: 't1', status: 'paused' }, { kind: 'chat' }, NOW, TZ).stopRun, true);
    const paused = { id: 't1', status: 'paused' as const, schedule: { type: 'once' as const, at: '2026-12-22T10:00:00.000Z' } };
    const r = checkUpdate(paused, { id: 't1', status: 'active' }, { kind: 'chat' }, NOW, TZ);
    assert.equal(r.patch?.nextRunAt?.toISOString(), '2026-12-22T10:00:00.000Z');
  });
});

describe('afterRun', () => {
  const cronTask: TaskState = { title: 'Watch', status: 'active', schedule: { type: 'cron', expr: '0 8 * * *' }, nextRunAt: NOW, consecutiveFailures: 0 };
  const onceTask: TaskState = { title: 'Call mum', status: 'active', schedule: { type: 'once', at: NOW.toISOString() }, nextRunAt: NOW, consecutiveFailures: 0 };

  test('cron success: next time, failures reset', () => {
    const t = afterRun({ ...cronTask, consecutiveFailures: 2 }, { status: 'done', notifications: 0 }, true, NOW, TZ);
    assert.equal(t.patch.consecutiveFailures, 0);
    assert.equal(t.patch.nextRunAt?.toISOString(), '2026-12-23T07:00:00.000Z');
    assert.equal(t.notice, undefined);
  });

  test('cron: third failure in a row pauses and notifies', () => {
    const t1 = afterRun(cronTask, { status: 'failed', error: 'boom', notifications: 0 }, true, NOW, TZ);
    assert.equal(t1.patch.consecutiveFailures, 1);
    assert.equal(t1.patch.status, undefined);
    const t3 = afterRun({ ...cronTask, consecutiveFailures: 2 }, { status: 'failed', error: 'boom', notifications: 0 }, true, NOW, TZ);
    assert.equal(t3.patch.status, 'paused');
    assert.match(t3.notice ?? '', /paused after 3 failed runs.*boom/);
  });

  test('cron: interrupted and stopped runs do not count', () => {
    const i = afterRun({ ...cronTask, consecutiveFailures: 2 }, { status: 'interrupted', notifications: 0 }, true, NOW, TZ);
    assert.equal(i.patch.consecutiveFailures, undefined);
    assert.equal(i.patch.nextRunAt?.toISOString(), '2026-12-23T07:00:00.000Z');
    const s = afterRun({ ...cronTask, consecutiveFailures: 2 }, { status: 'stopped', notifications: 0 }, true, NOW, TZ);
    assert.deepEqual(Object.keys(s.patch), ['lastRunAt']);
  });

  test('once success: done', () => {
    const t = afterRun(onceTask, { status: 'done', notifications: 1 }, true, NOW, TZ);
    assert.equal(t.patch.status, 'done');
    assert.equal(t.patch.nextRunAt, null);
  });

  test('once failure: retried at the next tick, failed with a notice on the third attempt', () => {
    const t1 = afterRun(onceTask, { status: 'failed', error: 'boom', notifications: 0 }, true, NOW, TZ);
    assert.equal(t1.patch.status, undefined);
    assert.equal(t1.patch.consecutiveFailures, 1);
    assert.equal(t1.patch.nextRunAt?.getTime(), NOW.getTime());
    const t2 = afterRun({ ...onceTask, consecutiveFailures: 1 }, { status: 'interrupted', notifications: 0 }, true, NOW, TZ);
    assert.equal(t2.patch.consecutiveFailures, 2);
    const t3 = afterRun({ ...onceTask, consecutiveFailures: 2 }, { status: 'failed', error: 'boom', notifications: 0 }, true, NOW, TZ);
    assert.equal(t3.patch.status, 'failed');
    assert.equal(t3.notice, 'Reminder "Call mum" didn\'t run: boom');
  });

  test('once: a failed or interrupted run that already notified counts as done', () => {
    for (const status of ['failed', 'interrupted'] as const) {
      const t = afterRun(onceTask, { status, error: 'boom', notifications: 1 }, true, NOW, TZ);
      assert.equal(t.patch.status, 'done', status);
      assert.equal(t.notice, undefined);
    }
  });

  test('once: a run that rescheduled itself stays active', () => {
    const later = { ...onceTask, schedule: { type: 'once' as const, at: '2026-12-22T15:00:00.000Z' } };
    const t = afterRun(later, { status: 'done', notifications: 0, scheduleChanged: true }, true, NOW, TZ);
    assert.equal(t.patch.status, undefined);
    assert.equal(t.patch.nextRunAt?.toISOString(), '2026-12-22T15:00:00.000Z');
  });

  test('a run that cancelled its task leaves it cancelled', () => {
    const t = afterRun({ ...cronTask, status: 'cancelled' }, { status: 'done', notifications: 0 }, true, NOW, TZ);
    assert.equal(t.patch.status, undefined);
    assert.equal(t.patch.nextRunAt, null);
  });

  test('Run now: a not-yet-due task keeps its time; a failed one-off becomes done on success', () => {
    const notDue = { ...onceTask, nextRunAt: new Date(NOW.getTime() + 3600_000) };
    assert.equal(isScheduledRun('manual', notDue, NOW), false);
    assert.equal(isScheduledRun('manual', onceTask, NOW), true);
    assert.equal(isScheduledRun('manual', { ...onceTask, status: 'paused' }, NOW), false);
    assert.deepEqual(Object.keys(afterRun(notDue, { status: 'done', notifications: 0 }, false, NOW, TZ).patch), ['lastRunAt']);
    const failed = { ...onceTask, status: 'failed' as const, consecutiveFailures: 3, nextRunAt: null };
    assert.equal(afterRun(failed, { status: 'done', notifications: 0 }, false, NOW, TZ).patch.status, 'done');
    const again = afterRun(failed, { status: 'failed', error: 'x', notifications: 0 }, false, NOW, TZ);
    assert.equal(again.patch.status, undefined);
    assert.equal(again.notice, undefined);
  });
});

describe('afterBudgetSkip', () => {
  test('cron: moves to the next time', () => {
    const t = afterBudgetSkip({ title: 'W', status: 'active', schedule: { type: 'cron', expr: '0 8 * * *' }, nextRunAt: NOW, consecutiveFailures: 0 }, true, NOW, TZ);
    assert.equal(t.patch.nextRunAt?.toISOString(), '2026-12-23T07:00:00.000Z');
    assert.equal(t.notice, undefined);
  });

  test('once: fails at once with a notice, not retried', () => {
    const t = afterBudgetSkip({ title: 'R', status: 'active', schedule: { type: 'once', at: NOW.toISOString() }, nextRunAt: NOW, consecutiveFailures: 0 }, true, NOW, TZ);
    assert.equal(t.patch.status, 'failed');
    assert.match(t.notice ?? '', /Reminder "R" didn't run: the daily cost cap/);
  });

  test('a manual run that is not due changes nothing', () => {
    const t = afterBudgetSkip({ title: 'R', status: 'paused', schedule: { type: 'once', at: NOW.toISOString() }, nextRunAt: NOW, consecutiveFailures: 0 }, false, NOW, TZ);
    assert.deepEqual(t.patch, {});
  });
});
