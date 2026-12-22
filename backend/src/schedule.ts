/**
 * The pure rules of scheduled tasks (docs/specs/2026-12-22-scheduled-tasks.md): checking a
 * schedule, computing the next run, what a task tool may change, and how a task's state
 * moves after a run. No database or model here, so all of it is unit-tested.
 */
import { Cron } from 'croner';
import type { RunStatus, Schedule, Task, TaskStatus } from './db/schema.js';
import { localTime, parseTimestamp, timeZone } from './time.js';

/** The shortest allowed gap between two runs of a cron task. */
export const MIN_INTERVAL_MS = 15 * 60_000;
/** Active and paused tasks an agent may have. */
export const MAX_OPEN_TASKS = 20;
export const MAX_NOTES = 2_000;
/** Failed runs in a row before a cron task is paused, and attempts of a one-off task. */
export const MAX_FAILURES = 3;
/** notify_user calls per run. */
export const MAX_NOTIFICATIONS = 3;

/** A schedule as the model writes it: flat, so every provider's tool schema handles it. */
export type ScheduleInput = { type: 'cron' | 'once'; expr?: string; at?: string };

type Ok<T> = T & { error?: undefined };
type Err = { error: string; patch?: undefined; stopRun?: undefined; schedule?: undefined; nextRunAt?: undefined };

function cronOf(expr: string, tz: string): Cron {
  return new Cron(expr, { timezone: tz, paused: true });
}

/** The first cron time after `after`, or undefined when it never fires again. */
export function nextCronRun(expr: string, after: Date, tz: string = timeZone): Date | undefined {
  return cronOf(expr, tz).nextRun(after) ?? undefined;
}

/** Checks a schedule from a tool call and returns it normalised, with its next run time. */
export function checkSchedule(input: ScheduleInput, now: Date, tz: string = timeZone): Ok<{ schedule: Schedule; nextRunAt: Date }> | Err {
  if (input.type === 'cron') {
    const expr = (input.expr ?? '').trim().replace(/\s+/g, ' ');
    if (!expr) return { error: 'A cron schedule needs `expr`, e.g. "30 7 * * 1-5".' };
    if (expr.split(' ').length !== 5) {
      return { error: `"${expr}" isn't a 5-field cron expression (minute hour day-of-month month day-of-week).` };
    }
    let times: Date[];
    try {
      times = cronOf(expr, tz).nextRuns(20, now);
    } catch (err) {
      return { error: `"${expr}" isn't a valid cron expression: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!times.length) return { error: `"${expr}" never runs after now.` };
    for (let i = 1; i < times.length; i++) {
      if (times[i]!.getTime() - times[i - 1]!.getTime() < MIN_INTERVAL_MS) {
        return {
          error:
            `"${expr}" runs more often than once every 15 minutes (e.g. at ${localTime(times[i - 1]!)} and ${localTime(times[i]!)}). ` +
            'Tasks may run at most every 15 minutes; use a wider schedule.',
        };
      }
    }
    return { schedule: { type: 'cron', expr }, nextRunAt: times[0]! };
  }
  if (input.type === 'once') {
    const at = parseTimestamp(input.at ?? '', tz);
    if (!at) {
      return { error: `A one-off schedule needs \`at\` as an ISO timestamp, e.g. "2026-12-24T15:00" (read in ${tz}).` };
    }
    if (at.getTime() <= now.getTime()) {
      return { error: `${localTime(at)} (${tz}) is not in the future; it's now ${localTime(now)}.` };
    }
    return { schedule: { type: 'once', at: at.toISOString() }, nextRunAt: at };
  }
  return { error: 'schedule.type must be "cron" or "once".' };
}

/** When a resumed task runs next: the next cron time, or a one-off's own time even if it passed. */
export function resumeTime(schedule: Schedule, now: Date, tz: string = timeZone): Date | null {
  if (schedule.type === 'once') return new Date(schedule.at);
  return nextCronRun(schedule.expr, now, tz) ?? null;
}

// ---------------------------------------------------------------------------
// What a task tool may change

export type TaskUpdateInput = {
  id: string;
  title?: string;
  instructions?: string;
  schedule?: ScheduleInput;
  scheduleText?: string;
  notes?: string;
  status?: 'active' | 'paused';
};

export type TaskPatch = Partial<Pick<Task, 'title' | 'instructions' | 'schedule' | 'scheduleText' | 'notes' | 'status' | 'nextRunAt' | 'consecutiveFailures'>>;

const RUN_FIELDS = new Set(['id', 'schedule', 'scheduleText', 'notes']);

/**
 * Checks an update_task call and turns it into a patch.
 * - chat: any field; `active` resumes a paused task or, with a new schedule, reactivates a
 *   finished one; `paused` pauses an active task.
 * - run: only the task being run, and only its schedule, scheduleText and notes. A run reads
 *   untrusted pages unattended, so it may never rewrite what the task does.
 */
export function checkUpdate(
  task: Pick<Task, 'id' | 'status' | 'schedule'>,
  input: TaskUpdateInput & Record<string, unknown>,
  mode: { kind: 'chat' } | { kind: 'run'; taskId: string },
  now: Date,
  tz: string = timeZone,
): Ok<{ patch: TaskPatch; stopRun: boolean }> | Err {
  if (mode.kind === 'run') {
    if (input.id !== mode.taskId) return { error: 'During a task run you can only change the task being run.' };
    const forbidden = Object.keys(input).filter((k) => !RUN_FIELDS.has(k) && input[k] !== undefined);
    if (forbidden.length) {
      return {
        error: `During a task run you can only change schedule, scheduleText and notes, not ${forbidden.join(', ')}. Instructions and title change only when the user asks in the chat.`,
      };
    }
  }
  if (input.notes !== undefined && input.notes.length > MAX_NOTES) {
    return { error: `notes is ${input.notes.length} characters; keep it under ${MAX_NOTES}.` };
  }
  const patch: TaskPatch = {};
  for (const k of ['title', 'instructions', 'scheduleText', 'notes'] as const) {
    if (input[k] !== undefined) patch[k] = input[k];
  }
  if (patch.title !== undefined && !patch.title.trim()) return { error: 'title can\'t be empty.' };
  if (patch.instructions !== undefined && !patch.instructions.trim()) return { error: 'instructions can\'t be empty.' };

  let checked: { schedule: Schedule; nextRunAt: Date } | undefined;
  if (input.schedule) {
    const c = checkSchedule(input.schedule, now, tz);
    if (c.error !== undefined) return { error: c.error };
    checked = c;
    patch.schedule = c.schedule;
    if (input.scheduleText === undefined) return { error: 'When you change the schedule, also give scheduleText describing it.' };
  }

  const finished = task.status === 'done' || task.status === 'failed' || task.status === 'cancelled';
  let stopRun = false;
  if (input.status === 'active') {
    if (finished) {
      if (!checked) {
        return { error: `The task is ${task.status}. To reactivate it, give a new schedule whose next time is in the future.` };
      }
      patch.status = 'active';
      patch.nextRunAt = checked.nextRunAt;
      patch.consecutiveFailures = 0;
    } else if (task.status === 'paused') {
      patch.status = 'active';
      patch.nextRunAt = checked?.nextRunAt ?? resumeTime(task.schedule, now, tz);
      patch.consecutiveFailures = 0;
    } else if (checked) {
      patch.nextRunAt = checked.nextRunAt;
    }
  } else if (input.status === 'paused') {
    if (finished) return { error: `The task is ${task.status}; only active tasks can be paused.` };
    patch.status = 'paused';
    if (checked) patch.nextRunAt = checked.nextRunAt;
    stopRun = task.status === 'active';
  } else if (checked && !finished) {
    patch.nextRunAt = checked.nextRunAt;
  }
  return { patch, stopRun };
}

// ---------------------------------------------------------------------------
// State after a run

export type RunEnd = {
  /** interrupted: aborted by a shutdown or found `running` at startup. */
  status: 'done' | 'failed' | 'stopped' | 'interrupted';
  error?: string | null;
  notifications: number;
  /** The run changed its own schedule with update_task. */
  scheduleChanged?: boolean;
};

export type TaskState = Pick<Task, 'title' | 'status' | 'schedule' | 'nextRunAt' | 'consecutiveFailures'>;

export type Transition = {
  patch: Partial<Pick<Task, 'status' | 'nextRunAt' | 'consecutiveFailures' | 'lastRunAt'>>;
  /** A backend notice to post (and push), if any. */
  notice?: string;
};

/**
 * A run on the task's own schedule, or a "Run now" that stands in for one (an active task
 * already due). Other manual runs leave the schedule, status and failure count alone.
 */
export function isScheduledRun(trigger: 'schedule' | 'manual', task: Pick<Task, 'status' | 'nextRunAt'>, startedAt: Date): boolean {
  return trigger === 'schedule' || (task.status === 'active' && task.nextRunAt !== null && task.nextRunAt <= startedAt);
}

function failedReminder(title: string, error: string): string {
  return `Reminder "${title}" didn't run: ${error}`;
}

/**
 * The task's new state after a run. `task` is the task as it is now (re-read after the run,
 * which may have cancelled or rescheduled it); `scheduled` is isScheduledRun() at the start.
 */
export function afterRun(task: TaskState, run: RunEnd, scheduled: boolean, now: Date, tz: string = timeZone): Transition {
  const patch: Transition['patch'] = { lastRunAt: now };
  // Stopped by the user (pause, cancel, delete): their action already set the status.
  if (run.status === 'stopped') return { patch };
  // The run cancelled its own task; it stays cancelled.
  if (task.status === 'cancelled' || task.status === 'done') return { patch: { ...patch, nextRunAt: null } };

  const error = run.error || (run.status === 'interrupted' ? 'interrupted by restart' : 'failed');
  const success = run.status === 'done';

  if (task.schedule.type === 'cron') {
    const next = nextCronRun(task.schedule.expr, now, tz) ?? null;
    if (!scheduled) {
      return { patch };
    }
    if (success) {
      return { patch: { ...patch, consecutiveFailures: 0, nextRunAt: next, ...(next ? {} : { status: 'done' as const }) } };
    }
    if (run.status === 'interrupted') return { patch: { ...patch, nextRunAt: next } };
    const failures = task.consecutiveFailures + 1;
    if (failures >= MAX_FAILURES && task.status === 'active') {
      return {
        patch: { ...patch, consecutiveFailures: failures, nextRunAt: next, status: 'paused' },
        notice: `Task "${task.title}" was paused after ${failures} failed runs in a row. Last error: ${error}`,
      };
    }
    return { patch: { ...patch, consecutiveFailures: failures, nextRunAt: next } };
  }

  // One-off task.
  const delivered = success || run.notifications > 0;
  if (task.status === 'failed') {
    // "Run now" on a failed reminder: done on success, otherwise it stays failed.
    return delivered ? { patch: { ...patch, status: 'done', nextRunAt: null, consecutiveFailures: 0 } } : { patch };
  }
  if (!scheduled) return { patch };
  if (delivered) {
    if (run.scheduleChanged && task.schedule.type === 'once' && task.status === 'active' && new Date(task.schedule.at) > now) {
      // The run moved its own time (e.g. snoozed): it runs again then.
      return { patch: { ...patch, consecutiveFailures: 0, nextRunAt: new Date(task.schedule.at) } };
    }
    return { patch: { ...patch, status: 'done', nextRunAt: null, consecutiveFailures: 0 } };
  }
  const attempts = task.consecutiveFailures + 1;
  if (attempts >= MAX_FAILURES) {
    return {
      patch: { ...patch, status: 'failed', nextRunAt: null, consecutiveFailures: attempts },
      notice: task.status === 'active' ? failedReminder(task.title, error) : undefined,
    };
  }
  // Retried at the next loop tick.
  return { patch: { ...patch, consecutiveFailures: attempts, nextRunAt: now } };
}

/** The task's new state after a run skipped for the daily cost cap. Budget skips aren't retried. */
export function afterBudgetSkip(task: TaskState, scheduled: boolean, now: Date, tz: string = timeZone): Transition {
  if (!scheduled) return { patch: {} };
  if (task.schedule.type === 'cron') return { patch: { nextRunAt: nextCronRun(task.schedule.expr, now, tz) ?? null } };
  return {
    patch: { status: 'failed', nextRunAt: null },
    notice: failedReminder(task.title, 'the daily cost cap for task runs was reached'),
  };
}

export type { RunStatus, TaskStatus };
