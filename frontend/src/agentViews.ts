export type AgentView = 'chat' | 'tasks' | 'memory' | 'browser' | 'screening' | 'settings';

export type AgentViewItem = { view: AgentView; label: string; href: string; count?: number; countLabel?: string; current: boolean };

/**
 * The views of one agent, in order. One list feeds both the desktop tabs and the phone's view menu,
 * so the Tasks count and the Browser rule can't drift apart. Browser shows while the browser is on,
 * and on the Browser view itself. Screening shows while screening is on, and on its own view; its
 * count is the flags waiting for a decision.
 */
export function agentViews(
  agent: { id: string },
  activeTasks: number | undefined,
  browserOn: boolean,
  view: string,
  screening?: { on: boolean; pendingFlags?: number },
): AgentViewItem[] {
  const base = `#/a/${agent.id}`;
  const items: Omit<AgentViewItem, 'current'>[] = [
    { view: 'chat', label: 'Chat', href: base },
    { view: 'tasks', label: 'Tasks', href: `${base}/tasks`, ...(activeTasks ? { count: activeTasks } : {}) },
    { view: 'memory', label: 'Memory', href: `${base}/memory` },
    ...(browserOn || view === 'browser' ? [{ view: 'browser' as const, label: 'Browser', href: `${base}/browser` }] : []),
    ...(screening?.on || view === 'screening'
      ? [
          {
            view: 'screening' as const,
            label: 'Screening',
            href: `${base}/screening`,
            ...(screening?.pendingFlags
              ? { count: screening.pendingFlags, countLabel: `${screening.pendingFlags} flagged, waiting` }
              : {}),
          },
        ]
      : []),
    { view: 'settings', label: 'Settings', href: `${base}/settings` },
  ];
  return items.map((item) => ({ ...item, current: item.view === view }));
}
