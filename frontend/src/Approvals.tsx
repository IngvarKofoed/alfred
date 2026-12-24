import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Approval } from './api';
import { ApprovalCard } from './ApprovalCard';
import { dateTime } from './format';
import { Monogram } from './Monogram';
import { useRefresh } from './refresh';

/** The inbox: what waits for a decision across all agents, and what was decided lately. */
export function Approvals({ onRefresh }: { /** For the badge. */ onRefresh: () => void }) {
  const [lists, setLists] = useState<{ pending: Approval[]; recent: Approval[] }>();
  const [error, setError] = useState<string>();
  const request = useRef(0);

  const reload = useCallback(async () => {
    const seq = ++request.current;
    onRefresh();
    try {
      const [pending, recent] = await Promise.all([api.approvals('pending'), api.approvals('recent')]);
      if (seq !== request.current) return;
      setLists({ pending, recent: recent.filter((a) => a.status !== 'pending') });
      setError(undefined);
    } catch (err) {
      if (seq === request.current) setError((err as Error).message);
    }
  }, [onRefresh]);

  useEffect(() => {
    void reload();
  }, [reload]);
  useRefresh(reload, 15_000);

  if (!lists) return error ? <div className="center error">{error}</div> : <div className="center">Loading…</div>;

  const card = (a: Approval) => (
    <ApprovalCard
      key={a.id}
      approvalId={a.id}
      toolName={a.toolName}
      input={a.input}
      summary={a.summary}
      details={a.details}
      status={a.status}
      reason={a.reason}
      agentId={a.agentId}
      screening={a.screening}
      onDecided={() => void reload()}
      origin={
        <>
          <Monogram agent={{ id: a.agentId, name: a.agentName, icon: a.agentIcon, hue: a.agentHue }} size="sm" />
          <strong>{a.agentName}</strong>
          {a.origin.kind === 'chat' ? <a href={`#/a/${a.agentId}`}>in chat</a> : <span>task: {a.origin.taskTitle}</span>}
          <span>{dateTime(a.decidedAt ?? a.createdAt)}</span>
        </>
      }
    />
  );

  return (
    <div className="tasks">
      {error && <p className="error">{error}</p>}
      {lists.pending.length === 0 && <p className="empty">Nothing is waiting for your approval.</p>}
      {lists.pending.map(card)}
      {lists.recent.length > 0 && (
        <>
          <h3 className="memory-heading">Decided in the last 7 days</h3>
          {lists.recent.map(card)}
        </>
      )}
    </div>
  );
}
