import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AnswerParts } from './AnswerParts';
import {
  api,
  ApiError,
  RUNS_PAGE,
  type ChatMessage,
  type ModelOption,
  type RunStatus,
  type Task,
  type TaskList,
  type TaskMemory,
  type TaskRun,
} from './api';
import { dateTime, money } from './format';
import { BackIcon, ChevronIcon, LockIcon } from './icons';
import { noTasksText, taskActions } from './tasks';

type Props = {
  agentId: string;
  /** Set on a task's page, `#/a/<agentId>/tasks/<taskId>`. */
  taskId?: string;
  list?: TaskList;
  error?: string;
  /** The agent's current model, to say when it can't run tasks. */
  model?: ModelOption;
  /** The agent has screening on: its locks are recorded but ignored. */
  screening?: boolean;
  reload: () => Promise<void>;
};

const RUN_LABELS: Record<RunStatus, string> = {
  running: 'running',
  awaiting_approval: 'waiting for approval',
  done: 'done',
  failed: 'failed',
  stopped: 'stopped',
  skipped_budget: 'skipped (budget)',
};

const LOCKED_REASON =
  'Web search is off and page reads need your approval in its runs, because the task read private data (e.g. your calendar).';
/** While screening is on, the lock is recorded but no gate reads it (docs/specs/2026-12-24-safe-zone-for-screened-agents.md). */
const IGNORED_REASON =
  'This task read private data. While screening is on that doesn\'t lock its runs; turning screening off locks them again.';

export function Tasks({ agentId, taskId, list, error, model, screening, reload }: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  // A run waiting for approval can be decided elsewhere, so it is watched like a running one.
  const running = list?.tasks.some((t) => t.lastRun?.status === 'running' || t.lastRun?.status === 'awaiting_approval');

  // Runs aren't streamed, so check more often while one is in progress. Covers the list and a task's page.
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void reload(), 5000);
    return () => clearInterval(timer);
  }, [running, reload]);

  // Opening a task, and going back to the list, both start at the top.
  useLayoutEffect(() => {
    scroller.current?.scrollTo(0, 0);
  }, [taskId]);

  if (!list) return error ? <div className="center error">{error}</div> : <div className="center">Loading…</div>;

  if (taskId) {
    return (
      <div className="tasks task-page" ref={scroller}>
        <TaskPage
          key={taskId}
          agentId={agentId}
          task={list.tasks.find((t) => t.id === taskId)}
          error={error}
          model={model}
          screening={screening}
          reload={reload}
        />
      </div>
    );
  }

  const current = list.tasks.filter((t) => t.status === 'active' || t.status === 'paused');
  const finished = list.tasks.filter((t) => t.status !== 'active' && t.status !== 'paused');

  return (
    <div className="tasks" ref={scroller}>
      <div className="tasks-cost">
        <span>
          Tasks today: {money(list.taskCostToday)} of {money(list.dailyBudgetUsd)}
        </span>
        <span>Chat today: {money(list.chatCostToday)}</span>
      </div>
      {model?.tasks && !model.tasks.ok && <p className="notice">{noTasksText(model.tasks.reason)}</p>}
      {error && <p className="error">{error}</p>}

      {current.length === 0 && <p className="empty">No active tasks. Ask the agent in the chat to set one up.</p>}
      {current.map((t) => (
        <TaskCard key={t.id} agentId={agentId} task={t} screening={screening} />
      ))}

      {finished.length > 0 && (
        <details className="finished">
          <summary>Finished ({finished.length})</summary>
          <div className="finished-list">
            {finished.map((t) => (
              <TaskCard key={t.id} agentId={agentId} task={t} screening={screening} />
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

/** One task in the list: a link to its page, with no buttons. */
function TaskCard({ agentId, task, screening }: { agentId: string; task: Task; screening?: boolean }) {
  return (
    <a className="task" href={`#/a/${agentId}/tasks/${task.id}`}>
      <div className="task-main">
        <TaskSummary task={task} screening={screening} />
      </div>
      <ChevronIcon className="chev" />
    </a>
  );
}

/**
 * The title, badges, info lines and run error, on the card and the task page. A link can't hold
 * another link, so "Waiting for approval" is a link only on the page (`linkApproval`).
 */
function TaskSummary({
  task,
  linkApproval = false,
  page = false,
  screening = false,
}: {
  task: Task;
  linkApproval?: boolean;
  page?: boolean;
  screening?: boolean;
}) {
  const { running, waiting } = taskActions(task);
  const last = task.lastRun;
  return (
    <>
      <div className="task-head">
        {page ? <h2>{task.title}</h2> : <h3>{task.title}</h3>}
        <div className="task-badges">
          {task.privateNotes && (
            <span className="badge badge-locked" title={screening ? IGNORED_REASON : LOCKED_REASON}>
              <LockIcon size={11} />
              {screening ? 'Locked · ignored while screening is on' : 'Locked down'}
            </span>
          )}
          <span className={`badge badge-${running ? 'running' : task.status}`}>{running ? 'running' : task.status}</span>
        </div>
      </div>
      <div className="task-info">
        <span>{task.scheduleText}</span>
        {task.status === 'active' && task.nextRunAt && (
          <span title={dateTime(task.nextRunAt)}>Next run {relative(task.nextRunAt)}</span>
        )}
        <span title={last ? dateTime(last.startedAt) : undefined}>
          {waiting ? (
            linkApproval ? (
              <a href="#/approvals">Waiting for approval</a>
            ) : (
              <span className="waiting">Waiting for approval</span>
            )
          ) : last ? (
            `Last run ${RUN_LABELS[last.status]}, ${relative(last.startedAt, true)}`
          ) : (
            'Not run yet'
          )}
        </span>
      </div>
      {task.status === 'failed' && last?.error && <p className="error">{last.error}</p>}
    </>
  );
}

/** One task's own page: everyday actions on top, Runs | Details, and the hard-to-undo ones in Manage. */
function TaskPage({
  agentId,
  task,
  error,
  model,
  screening,
  reload,
}: {
  agentId: string;
  task?: Task;
  error?: string;
  model?: ModelOption;
  screening?: boolean;
  reload: () => Promise<void>;
}) {
  const [panel, setPanel] = useState<'runs' | 'details'>('runs');
  const [busy, setBusy] = useState(false);
  // Shown next to the control that failed: under Run now and Pause, or inside Manage.
  const [actError, setActError] = useState<{ at: 'top' | 'manage'; text: string }>();
  const listHref = `#/a/${agentId}/tasks`;

  const back = (
    <a href={listHref} className="crumb">
      <BackIcon size={18} />
      Tasks
    </a>
  );

  if (!task) {
    return (
      <>
        {back}
        {error && <p className="error">{error}</p>}
        <p className="empty">This task no longer exists.</p>
      </>
    );
  }

  const actions = taskActions(task);

  const act = async (at: 'top' | 'manage', action: () => Promise<unknown>, done?: () => void) => {
    setBusy(true);
    setActError(undefined);
    try {
      await action();
      done?.();
    } catch (err) {
      const conflict = err instanceof ApiError && err.status === 409;
      setActError({
        at,
        text: conflict
          ? (err.detail ?? "Can't do that right now: the task is busy or has changed. Try again shortly.")
          : (err as Error).message,
      });
    }
    await reload();
    setBusy(false);
  };

  return (
    <>
      {back}
      {error && <p className="error">{error}</p>}

      <div className="task-page-head">
        <TaskSummary task={task} linkApproval page screening={screening} />
      </div>

      {task.privateNotes && (
        <p className="task-locked">
          {screening
            ? 'This task read private data. While screening is on, that doesn\'t lock its runs: they fetch and browse without asking, and their pages are screened. If you turn screening off, its runs start with web search off and page reads needing your approval until you unlock it.'
            : 'This task read private data, so its runs start with web search off and page reads needing your approval.'}{' '}
          Unlock it once you've checked its instructions and notes; its runs then start with a fresh history.
        </p>
      )}

      {(actions.canRun || actions.canPause) && (
        <div className="task-now">
          {actions.canRun && (
            <button
              type="button"
              disabled={busy || actions.runDisabled}
              onClick={() => act('top', () => api.runTask(task.id))}
            >
              Run now
            </button>
          )}
          {actions.canPause && (
            <button
              type="button"
              disabled={busy}
              onClick={() => act('top', () => api.setTaskStatus(task.id, task.status === 'paused' ? 'active' : 'paused'))}
            >
              {task.status === 'paused' ? 'Resume' : 'Pause'}
            </button>
          )}
        </div>
      )}
      {actError?.at === 'top' && <p className="error">{actError.text}</p>}
      {model?.tasks && !model.tasks.ok && <p className="notice">{noTasksText(model.tasks.reason)}</p>}

      <div className="task-section">
        <div className="range task-switch" role="tablist">
          <button type="button" role="tab" aria-selected={panel === 'runs'} onClick={() => setPanel('runs')}>
            Runs
          </button>
          <button type="button" role="tab" aria-selected={panel === 'details'} onClick={() => setPanel('details')}>
            Details
          </button>
        </div>
        {panel === 'runs' ? <Runs task={task} reload={reload} /> : <Details task={task} />}
      </div>

      <div className="manage">
        <h3 className="manage-title">Manage</h3>
        <div className="manage-list">
          {actions.canUnlock && (
            <button
              type="button"
              className="manage-item"
              disabled={busy}
              onClick={() => {
                if (
                  confirm(
                    `Unlock "${task.title}"? Check its instructions and notes first: its runs will have web access again, and they won't see earlier runs.`,
                  )
                ) {
                  void act('manage', () => api.unlockTask(task.id));
                }
              }}
            >
              <strong>Unlock</strong>
              <small>Runs get web access back and start with a fresh history.</small>
            </button>
          )}
          {actions.canCancel && (
            <button
              type="button"
              className="manage-item"
              disabled={busy}
              onClick={() => {
                if (confirm(`Cancel the task "${task.title}"? Only the agent can start it again.`)) {
                  void act('manage', () => api.setTaskStatus(task.id, 'cancelled'));
                }
              }}
            >
              <strong>Cancel task</strong>
              <small>No more runs. Only the agent can start it again.</small>
            </button>
          )}
          <button
            type="button"
            className="manage-item manage-danger"
            disabled={busy}
            onClick={() => {
              if (confirm(`Delete the task "${task.title}" and its run history?`)) {
                // Replace, so Back doesn't return to the deleted task, and before the reload, so the
                // page never shows "This task no longer exists."
                void act('manage', () => api.deleteTask(task.id), () => location.replace(listHref));
              }
            }}
          >
            <strong>Delete task</strong>
            <small>Removes the task and its run history.</small>
          </button>
          {actError?.at === 'manage' && <p className="error manage-error">{actError.text}</p>}
        </div>
      </div>
    </>
  );
}

/** The task's instructions, and everything its next run is shown from earlier runs. */
function Details({ task }: { task: Task }) {
  const [memory, setMemory] = useState<TaskMemory>();
  const [error, setError] = useState<string>();
  const lastRun = `${task.lastRun?.id} ${task.lastRun?.status}`;

  useEffect(() => {
    let stale = false;
    api.taskMemory(task.id).then(
      (m) => {
        if (stale) return;
        setMemory(m);
        setError(undefined);
      },
      (err: Error) => !stale && setError(err.message),
    );
    return () => {
      stale = true;
    };
  }, [task.id, lastRun, task.notes, task.historyFrom]);

  const entries = (list: { at: string; content: string }[] | undefined, none: string) => {
    if (!list) return <span className="empty">{error ? '' : 'Loading…'}</span>;
    if (list.length === 0) return <span className="empty">{none}</span>;
    return list.map((e, i) => (
      <div key={i} className="task-memory-entry">
        <time dateTime={e.at} title={dateTime(e.at)}>
          {relative(e.at, true)}
        </time>
        <div>{e.content}</div>
      </div>
    ));
  };

  return (
    <dl className="task-details">
      <dt>Instructions</dt>
      <dd>{task.instructions}</dd>
      <dt>What the next run is shown</dt>
      <dd className="task-memory-note">The notes and the entries below go into the next run, so it can tell what it already reported.</dd>
      <dt>Notes</dt>
      <dd>{task.notes || <span className="empty">None yet. Runs keep notes here for the next run.</span>}</dd>
      <dt>Last run summaries (up to 3)</dt>
      <dd>{entries(memory?.earlierRuns.map((r) => ({ at: r.startedAt, content: r.content })), 'None yet.')}</dd>
      <dt>Last notifications sent (up to 5)</dt>
      <dd>{entries(memory?.earlierNotifications.map((n) => ({ at: n.createdAt, content: n.content })), 'None yet.')}</dd>
      {error && <dd className="error">{error}</dd>}
    </dl>
  );
}

function Runs({ task, reload }: { task: Task; reload: () => Promise<void> }) {
  const [runs, setRuns] = useState<TaskRun[]>();
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const lastRun = `${task.lastRun?.id} ${task.lastRun?.status}`;

  // The newest page, again whenever the task's last run changes. Older pages stay loaded.
  useEffect(() => {
    let stale = false;
    api.taskRuns(task.id).then(
      (page) => {
        if (stale) return;
        setError(undefined);
        setRuns((old) => {
          if (!old) setMore(page.length === RUNS_PAGE);
          return mergeRuns(old ?? [], page);
        });
      },
      (err: Error) => !stale && setError(err.message),
    );
    return () => {
      stale = true;
    };
  }, [task.id, lastRun]);

  const loadMore = async () => {
    setLoading(true);
    try {
      const page = await api.taskRuns(task.id, runs?.length ?? 0);
      setRuns((old) => mergeRuns(old ?? [], page));
      setMore(page.length === RUNS_PAGE);
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    }
    setLoading(false);
  };

  return (
    <div className="runs">
      {error && <p className="error">{error}</p>}
      {!runs && !error && <p className="empty">Loading…</p>}
      {runs?.length === 0 && <p className="empty">No runs yet.</p>}
      {runs?.map((run) => (
        <Run key={run.id} agentId={task.agentId} run={run} reload={reload} />
      ))}
      {more && (
        <button type="button" onClick={loadMore} disabled={loading}>
          Show older runs
        </button>
      )}
    </div>
  );
}

function Run({ agentId, run, reload }: { agentId: string; run: TaskRun; reload: () => Promise<void> }) {
  const parts: ChatMessage['parts'] = run.parts ?? (run.content ? [{ type: 'text', text: run.content }] : []);
  return (
    <article className="run">
      <div className="run-head">
        <span>{dateTime(run.startedAt)}</span>
        {run.status === 'awaiting_approval' ? (
          <a href="#/approvals">Waiting for approval</a>
        ) : (
          <span className={run.status === 'failed' ? 'activity-error' : undefined}>{RUN_LABELS[run.status]}</span>
        )}
        {run.cost != null && <span>{money(run.cost)}</span>}
        {run.notifications > 0 && <span className="badge badge-active">notified</span>}
      </div>
      <AnswerParts agentId={agentId} parts={parts} live={run.status === 'running'} onDecided={() => void reload()} />
      {run.error && <p className="error">{run.error}</p>}
    </article>
  );
}

/** Newest first; a run in `page` replaces the older copy of itself. */
function mergeRuns(old: TaskRun[], page: TaskRun[]): TaskRun[] {
  const byId = new Map([...old, ...page].map((r) => [r.id, r]));
  return [...byId.values()].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

const relativeFormat = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

/** "in 5 minutes", "2 hours ago". A future time that has passed is "due now". */
function relative(iso: string, past = false): string {
  const seconds = (Date.parse(iso) - Date.now()) / 1000;
  if (!past && seconds <= 0) return 'due now';
  const abs = Math.abs(seconds);
  if (abs < 60) return past ? 'just now' : 'in less than a minute';
  if (abs < 3600) return relativeFormat.format(Math.round(seconds / 60), 'minute');
  if (abs < 86_400) return relativeFormat.format(Math.round(seconds / 3600), 'hour');
  return relativeFormat.format(Math.round(seconds / 86_400), 'day');
}
