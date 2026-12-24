import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type ModelOption, type Task, type TaskList } from './api';
import { useRefresh } from './refresh';

export function noTasksText(reason?: NonNullable<ModelOption['tasks']>['reason']): string {
  if (reason === 'no-price') return "This model can't run tasks: it has no price in config/models.json.";
  if (reason === 'no-mixed-tools') return "This model can't run tasks: it can't combine web search with other tools.";
  return "This model can't run tasks.";
}

/**
 * Which actions a task offers, and when Run now is greyed out. The card and the task page both
 * read this, so the rules can't drift apart.
 */
export function taskActions(task: Pick<Task, 'status' | 'schedule' | 'lastRun' | 'privateNotes'>) {
  const current = task.status === 'active' || task.status === 'paused';
  const running = task.lastRun?.status === 'running';
  const waiting = task.lastRun?.status === 'awaiting_approval';
  return {
    current,
    running,
    waiting,
    canPause: current,
    canRun: current || (task.status === 'failed' && task.schedule.type === 'once'),
    runDisabled: running || waiting,
    canCancel: current,
    canUnlock: !!task.privateNotes,
  };
}

/** The tasks of one agent, kept up to date. `view` reloads them on navigation. */
export function useTasks(agentId: string | undefined, view: string) {
  const [state, setState] = useState<{ agentId: string; list?: TaskList; error?: string }>();
  const request = useRef(0);

  const reload = useCallback(async () => {
    if (!agentId) return;
    const seq = ++request.current;
    try {
      const list = await api.tasks(agentId);
      if (seq === request.current) setState({ agentId, list });
    } catch (err) {
      if (seq !== request.current) return;
      // Keep showing what we had; only report the failure.
      setState((s) => ({ agentId, list: s?.agentId === agentId ? s.list : undefined, error: (err as Error).message }));
    }
  }, [agentId]);

  useEffect(() => {
    void reload();
  }, [reload, view]);
  useRefresh(reload);

  const mine = state && state.agentId === agentId ? state : undefined;
  return { list: mine?.list, error: mine?.error, reload };
}
