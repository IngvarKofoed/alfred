/**
 * The tools an agent manages its scheduled tasks with (docs/specs/2026-12-22-scheduled-tasks.md).
 * In chat: list_tasks, create_task, update_task and cancel_task on its own tasks. During a
 * task run: notify_user, plus update_task (schedule and notes only) and cancel_task on the
 * task being run.
 */
import { tool, type ToolSet } from 'ai';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from './db/client.js';
import { type Agent, type Task, taskRuns, tasks } from './db/schema.js';
import { type TaskSupport, taskSupportText } from './llm.js';
import { checkSchedule, checkUpdate, MAX_NOTES, MAX_NOTIFICATIONS, MAX_OPEN_TASKS, type TaskUpdateInput } from './schedule.js';
import { localTime, timeZone } from './time.js';

const scheduleSchema = z
  .object({
    type: z.enum(['cron', 'once']),
    expr: z
      .string()
      .optional()
      .describe('For type "cron": a 5-field cron expression (minute hour day-of-month month day-of-week), e.g. "30 7 * * 1-5".'),
    at: z
      .string()
      .optional()
      .describe(`For type "once": an ISO timestamp, e.g. "2026-12-24T15:00". Without an offset it is read in ${timeZone}.`),
  })
  .describe(`When the task runs, in ${timeZone}. At most once every 15 minutes.`);

const idSchema = z.string().describe('The task id');

function describeTask(t: Task) {
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    schedule: t.schedule,
    scheduleText: t.scheduleText,
    nextRun: t.nextRunAt && (t.status === 'active' || t.status === 'paused') ? localTime(t.nextRunAt) : null,
  };
}

async function ownTask(agentId: string, id: string): Promise<Task | undefined> {
  if (!z.uuid().safeParse(id).success) return undefined;
  const [task] = await db.select().from(tasks).where(and(eq(tasks.id, id), eq(tasks.agentId, agentId)));
  return task;
}

async function openTaskCount(agentId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(tasks)
    .where(and(eq(tasks.agentId, agentId), inArray(tasks.status, ['active', 'paused'])));
  return Number(row?.n ?? 0);
}

async function applyPatch(id: string, patch: Partial<Task>): Promise<Task> {
  const [updated] = await db
    .update(tasks)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(tasks.id, id))
    .returning();
  return updated!;
}

/** The "Your tasks" block of the chat system prompt. Changes only when tasks change. */
export function tasksPrompt(open: Pick<Task, 'id' | 'title' | 'status' | 'schedule' | 'scheduleText'>[], support: TaskSupport): string {
  if (!support.ok) {
    return `# Your tasks\nScheduled tasks are unavailable: ${taskSupportText(support)}. Tell the user if they ask for one.`;
  }
  const lines = [
    '# Your tasks',
    `You can give yourself scheduled tasks with create_task: recurring (cron) or one-off, in ${timeZone}, at most every 15 minutes. ` +
      'A task run does not see this conversation, so write instructions that stand on their own. ' +
      'A run tells the user something only by calling notify_user. ' +
      'Messages starting with [From task "…" (id)] were sent by your task runs.',
  ];
  if (!open.length) lines.push('You have no active or paused tasks.');
  for (const t of open) {
    const sched = t.schedule.type === 'cron' ? `cron ${t.schedule.expr}` : `once at ${localTime(new Date(t.schedule.at))}`;
    lines.push(`- ${t.id}: "${t.title}", ${t.scheduleText} (${sched}), ${t.status}`);
  }
  return lines.join('\n');
}

export async function openTasks(agentId: string): Promise<Task[]> {
  return db
    .select()
    .from(tasks)
    .where(and(eq(tasks.agentId, agentId), inArray(tasks.status, ['active', 'paused'])))
    .orderBy(tasks.createdAt);
}

export type TaskToolDeps = {
  /** Aborts the task's run in progress, if any (recorded as `stopped`). */
  stopRun: (taskId: string) => void;
  /** Whether the answer has read private connector data: what it writes into a task is flagged. */
  privateSeen?: () => boolean;
  /**
   * Called when list_tasks returns a task flagged `privateNotes`: its notes and instructions may
   * hold private data and text a run read from others, so the answer locks down like after a
   * private connector read (docs/specs/2026-12-23-connectors.md).
   */
  onPrivateRead?: () => void;
  now?: () => Date;
};

/** The chat-side task tools for an agent. */
export function chatTaskTools(agent: Pick<Agent, 'id'>, deps: TaskToolDeps): ToolSet {
  const now = deps.now ?? (() => new Date());
  return {
    list_tasks: tool({
      description:
        'Lists your scheduled tasks (all statuses unless filtered), each with its schedule, next run and last run ' +
        '(time, status, whether it notified the user).',
      inputSchema: z.object({
        status: z.enum(['active', 'paused', 'done', 'failed', 'cancelled']).optional().describe('Only tasks with this status'),
      }),
      execute: async ({ status }) => {
        const rows = await db
          .select()
          .from(tasks)
          .where(and(eq(tasks.agentId, agent.id), status ? eq(tasks.status, status) : undefined))
          .orderBy(tasks.createdAt);
        if (rows.some((t) => t.privateNotes)) deps.onPrivateRead?.();
        const out = [];
        for (const t of rows) {
          const [last] = await db
            .select()
            .from(taskRuns)
            .where(eq(taskRuns.taskId, t.id))
            .orderBy(desc(taskRuns.startedAt))
            .limit(1);
          out.push({
            ...describeTask(t),
            instructions: t.instructions,
            notes: t.notes,
            lastRun: last
              ? { at: localTime(last.startedAt), status: last.status, notifiedUser: last.notifications > 0, error: last.error ?? undefined }
              : null,
          });
        }
        return { timeZone, tasks: out };
      },
    }),

    create_task: tool({
      description:
        'Creates a scheduled task that you run on your own, e.g. "every weekday at 07:30, check X and tell me if it changed" ' +
        'or a one-off reminder. Each run gets the task instructions as its prompt, but not this conversation, so the ' +
        'instructions must say everything the run needs. A run reaches the user only by calling notify_user.',
      inputSchema: z.object({
        title: z.string().min(1).max(200).describe('Short name shown to the user'),
        instructions: z.string().min(1).max(20_000).describe('What each run should do and when to notify the user'),
        schedule: scheduleSchema,
        scheduleText: z.string().min(1).max(200).describe('The schedule in plain words, e.g. "weekdays at 07:30"'),
        notes: z.string().max(MAX_NOTES).optional().describe('Starting notes for the runs, e.g. what is already known'),
      }),
      execute: async (input) => {
        const t = now();
        const checked = checkSchedule(input.schedule, t);
        if (checked.error !== undefined) return { error: checked.error };
        if ((await openTaskCount(agent.id)) >= MAX_OPEN_TASKS) {
          return { error: `You already have ${MAX_OPEN_TASKS} active or paused tasks. Cancel one first.` };
        }
        const [task] = await db
          .insert(tasks)
          .values({
            agentId: agent.id,
            title: input.title.trim(),
            instructions: input.instructions,
            schedule: checked.schedule,
            scheduleText: input.scheduleText.trim(),
            notes: input.notes ?? '',
            nextRunAt: checked.nextRunAt,
            privateNotes: deps.privateSeen?.() ?? false,
          })
          .returning();
        return { task: describeTask(task!) };
      },
    }),

    update_task: tool({
      description:
        'Changes one of your tasks. status "paused" pauses it; "active" resumes a paused task, or reactivates a ' +
        'done, failed or cancelled one together with a new schedule. When you change the schedule, also give scheduleText.',
      inputSchema: z.object({
        id: idSchema,
        title: z.string().min(1).max(200).optional(),
        instructions: z.string().min(1).max(20_000).optional(),
        schedule: scheduleSchema.optional(),
        scheduleText: z.string().min(1).max(200).optional(),
        notes: z.string().optional(),
        status: z.enum(['active', 'paused']).optional(),
      }),
      execute: async (input) => {
        const task = await ownTask(agent.id, input.id);
        if (!task) return { error: `You have no task with id ${input.id}.` };
        const t = now();
        const checked = checkUpdate(task, input as TaskUpdateInput, { kind: 'chat' }, t);
        if (checked.error !== undefined) return { error: checked.error };
        if (checked.patch.status === 'active' && task.status !== 'active' && task.status !== 'paused') {
          if ((await openTaskCount(agent.id)) >= MAX_OPEN_TASKS) {
            return { error: `You already have ${MAX_OPEN_TASKS} active or paused tasks. Cancel one first.` };
          }
        }
        const wroteText = checked.patch.instructions !== undefined || checked.patch.notes !== undefined;
        const updated = await applyPatch(task.id, { ...checked.patch, ...(wroteText && deps.privateSeen?.() ? { privateNotes: true } : {}) });
        if (checked.stopRun) deps.stopRun(task.id);
        return { task: describeTask(updated) };
      },
    }),

    cancel_task: tool({
      description: 'Cancels one of your tasks for good. It stays listed with its history; a run in progress is stopped.',
      inputSchema: z.object({ id: idSchema }),
      execute: async ({ id }) => {
        const task = await ownTask(agent.id, id);
        if (!task) return { error: `You have no task with id ${id}.` };
        if (task.status === 'cancelled') return { task: describeTask(task) };
        const updated = await applyPatch(task.id, { status: 'cancelled', nextRunAt: null });
        deps.stopRun(task.id);
        return { task: describeTask(updated) };
      },
    }),
  };
}

export type RunToolContext = {
  agent: Pick<Agent, 'id' | 'name'>;
  task: Pick<Task, 'id'>;
  runId: string;
  /** Posts the message into the conversation and pushes it. */
  notify: (message: string) => Promise<void>;
  /** Set when the run changed its task's schedule. */
  state: { notifications: number; scheduleChanged: boolean };
  now?: () => Date;
  /** Whether the run has read private connector data: notes it writes are flagged. */
  privateSeen?: () => boolean;
};

/** The task tools a run gets: notify_user, and update_task/cancel_task on its own task. */
export function runTaskTools(ctx: RunToolContext): ToolSet {
  const now = ctx.now ?? (() => new Date());
  return {
    notify_user: tool({
      description:
        `Sends the user a message: it appears in the conversation and as a push notification on their phone. ` +
        `Call it only when the user should know something now. At most ${MAX_NOTIFICATIONS} times per run.`,
      inputSchema: z.object({ message: z.string().min(1).max(10_000).describe('The message, written for the user') }),
      execute: async ({ message }) => {
        if (ctx.state.notifications >= MAX_NOTIFICATIONS) {
          return { error: `You already notified the user ${MAX_NOTIFICATIONS} times in this run.` };
        }
        // Counted before sending, so a restart mid-send never sends a reminder twice;
        // taken back if sending fails, so an undelivered reminder isn't counted as delivered.
        const count = (delta: number) =>
          db
            .update(taskRuns)
            .set({ notifications: sql`${taskRuns.notifications} + ${delta}` })
            .where(eq(taskRuns.id, ctx.runId));
        ctx.state.notifications++;
        let counted = false;
        try {
          await count(1);
          counted = true;
          await ctx.notify(message);
        } catch (err) {
          ctx.state.notifications--;
          if (counted) await count(-1).catch(() => undefined);
          throw err;
        }
        return { ok: true };
      },
    }),

    update_task: tool({
      description:
        `Changes the task being run: its schedule (e.g. to back off), scheduleText and notes. ` +
        `Notes (at most ${MAX_NOTES} characters) replace the old ones and are given to the next run: keep there what it ` +
        'needs, e.g. what you already reported. You can\'t change the instructions or title during a run.',
      inputSchema: z.looseObject({
        id: idSchema,
        schedule: scheduleSchema.optional(),
        scheduleText: z.string().min(1).max(200).optional(),
        notes: z.string().optional(),
      }),
      execute: async (input) => {
        const task = await ownTask(ctx.agent.id, input.id);
        if (!task || task.id !== ctx.task.id) return { error: 'During a task run you can only change the task being run.' };
        const checked = checkUpdate(task, input as TaskUpdateInput & Record<string, unknown>, { kind: 'run', taskId: ctx.task.id }, now());
        if (checked.error !== undefined) return { error: checked.error };
        const flag = checked.patch.notes !== undefined && ctx.privateSeen?.() ? { privateNotes: true } : {};
        const updated = await applyPatch(task.id, { ...checked.patch, ...flag });
        if (checked.patch.schedule) ctx.state.scheduleChanged = true;
        return { task: describeTask(updated) };
      },
    }),

    cancel_task: tool({
      description: 'Cancels the task being run for good, e.g. once what it waited for has happened. This run still finishes.',
      inputSchema: z.object({ id: idSchema }),
      execute: async ({ id }) => {
        if (id !== ctx.task.id) return { error: 'During a task run you can only cancel the task being run.' };
        const updated = await applyPatch(ctx.task.id, { status: 'cancelled', nextRunAt: null });
        return { task: describeTask(updated) };
      },
    }),
  };
}

/**
 * The patch for the user's own edit of a task's instructions or notes. It leaves `privateNotes`
 * alone: earlier runs' summaries may still carry private data; only Unlock clears it
 * (docs/specs/2026-12-23-connectors.md).
 */
export function userEditPatch(input: { instructions?: string; notes?: string }): Partial<Task> {
  return {
    ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
    ...(input.notes !== undefined ? { notes: input.notes } : {}),
  };
}

/**
 * Unlocks a task the user has checked: clears `privateNotes` and starts a fresh history, so later
 * runs don't see runs or notifications from before (docs/specs/2026-12-23-connectors.md).
 */
export async function unlockTask(id: string, now = new Date()): Promise<Task | undefined> {
  const [task] = await db.update(tasks).set({ privateNotes: false, historyFrom: now, updatedAt: now }).where(eq(tasks.id, id)).returning();
  return task;
}
