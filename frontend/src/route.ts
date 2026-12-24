export type Route =
  | { view: 'home' }
  | { view: 'new' }
  | { view: 'approvals'; approvalId?: string }
  | { view: 'usage' }
  | { view: 'chat' | 'settings' | 'tasks' | 'memory' | 'browser' | 'screening'; id: string; taskId?: string };

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/');
  if (parts[0] === 'new') return { view: 'new' };
  // `#/approvals/<id>` is one approval's page, inside the inbox.
  if (parts[0] === 'approvals') return parts[1] ? { view: 'approvals', approvalId: parts[1] } : { view: 'approvals' };
  if (parts[0] === 'usage') return { view: 'usage' };
  // `agents/<id>` is the form in push links about a broken connection.
  if ((parts[0] === 'a' || parts[0] === 'agents') && parts[1]) {
    const sub = parts[2];
    const view = sub === 'settings' || sub === 'tasks' || sub === 'memory' || sub === 'browser' || sub === 'screening' ? sub : 'chat';
    // `#/a/<id>/tasks/<taskId>` is one task's page, inside the Tasks view.
    if (view === 'tasks' && parts[3]) return { view, id: parts[1], taskId: parts[3] };
    return { view, id: parts[1] };
  }
  return { view: 'home' };
}
