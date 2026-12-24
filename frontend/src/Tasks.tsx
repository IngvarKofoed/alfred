import { useEffect, useState } from 'react';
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
import { noTasksText } from './tasks';

type Props = {
  list?: TaskList;
  error?: string;
  /** The agent's current model, to say when it can't run tasks. */
  model?: ModelOption;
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

export function Tasks({ list, error, model, reload }: Props) {
  // A run waiting for approval can be decided elsewhere, so it is watched like a running one.
  const running = list?.tasks.some((t) => t.lastRun?.status === 'running' || t.lastRun?.status === 'awaiting_approval');

  // Runs aren't streamed, so check more often while one is in progress.
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void reload(), 5000);
    return () => clearInterval(timer);
  }, [running, reload]);

  if (!list) return error ? <div className="center error">{error}</div> : <div className="center">Loading…</div>;

  const current = list.tasks.filter((t) => t.status === 'active' || t.status === 'paused');
  const finished = list.tasks.filter((t) => t.status !== 'active' && t.status !== 'paused');

  return (
    <div className="tasks">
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
        <TaskCard key={t.id} task={t} reload={reload} />
      ))}

      {finished.length > 0 && (
        <details className="finished">
          <summary>Finished ({finished.length})</summary>
          <div className="finished-list">
            {finished.map((t) => (
              <TaskCard key={t.id} task={t} reload={reload} />
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function TaskCard({ task, reload }: { task: Task; reload: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const current = task.status === 'active' || task.status === 'paused';
  const last = task.lastRun;
  const running = last?.status === 'running';
  const waiting = last?.status === 'awaiting_approval';
  const canRun = current || (task.status === 'failed' && task.schedule.type === 'once');

  const act = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (err) {
      const conflict = err instanceof ApiError && err.status === 409;
      setError(
        conflict
          ? (err.detail ?? "Can't do that right now: the task is busy or has changed. Try again shortly.")
          : (err as Error).message,
      );
    }
    await reload();
    setBusy(false);
  };

  return (
    <section className="task">
      <div className="task-head">
        <h3>{task.title}</h3>
        {task.privateNotes && (
          <span
            className="badge badge-locked"
            title="Web search is off and page reads need your approval in its runs, because the task read private data (e.g. your calendar)."
          >
            Locked down — read private data
          </span>
        )}
        <span className={`badge badge-${running ? 'running' : task.status}`}>{running ? 'running' : task.status}</span>
      </div>
      {task.privateNotes && (
        <p className="task-locked">
          This task read private data, so its runs start with web search off and page reads needing your approval. Unlock
          it once you've checked its instructions and notes; its runs then start with a fresh history.
        </p>
      )}
      <div className="task-info">
        <span>{task.scheduleText}</span>
        {task.status === 'active' && task.nextRunAt && (
          <span title={dateTime(task.nextRunAt)}>Next run {relative(task.nextRunAt)}</span>
        )}
        <span title={last ? dateTime(last.startedAt) : undefined}>
          {waiting ? (
            <a href="#/approvals">Waiting for approval</a>
          ) : last ? (
            `Last run ${RUN_LABELS[last.status]}, ${relative(last.startedAt, true)}`
          ) : (
            'Not run yet'
          )}
        </span>
      </div>
      {task.status === 'failed' && last?.error && <p className="error">{last.error}</p>}
      {error && <p className="error">{error}</p>}

      <div className="task-actions">
        <button type="button" aria-expanded={details} onClick={() => setDetails(!details)}>
          {details ? 'Hide details' : 'Show details'}
        </button>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Hide runs' : 'Show runs'}
        </button>
        {current && (
          <button
            type="button"
            disabled={busy}
            onClick={() => act(() => api.setTaskStatus(task.id, task.status === 'paused' ? 'active' : 'paused'))}
          >
            {task.status === 'paused' ? 'Resume' : 'Pause'}
          </button>
        )}
        {canRun && (
          <button type="button" disabled={busy || running || waiting} onClick={() => act(() => api.runTask(task.id))}>
            Run now
          </button>
        )}
        {current && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (confirm(`Cancel the task "${task.title}"? Only the agent can start it again.`)) {
                void act(() => api.setTaskStatus(task.id, 'cancelled'));
              }
            }}
          >
            Cancel
          </button>
        )}
        {task.privateNotes && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (
                confirm(
                  `Unlock "${task.title}"? Check its instructions and notes first: its runs will have web access again, and they won't see earlier runs.`,
                )
              ) {
                void act(() => api.unlockTask(task.id));
              }
            }}
          >
            Unlock
          </button>
        )}
        <button
          type="button"
          className="danger"
          disabled={busy}
          onClick={() => {
            if (confirm(`Delete the task "${task.title}" and its run history?`)) void act(() => api.deleteTask(task.id));
          }}
        >
          Delete
        </button>
      </div>

      {details && <Details task={task} />}
      {open && <Runs task={task} reload={reload} />}
    </section>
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
