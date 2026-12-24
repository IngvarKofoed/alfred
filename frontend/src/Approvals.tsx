import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Approval } from './api';
import { ApprovalDecision, ApprovalFacts, OutcomeBadge, shownStatus, type Answer } from './ApprovalCard';
import { outcomeOf, sortDecided, sortPending } from './approvals';
import { ago, dateTime } from './format';
import { ChevronIcon } from './icons';
import { Monogram } from './Monogram';
import { useRefresh } from './refresh';

/**
 * The inbox: what waits for a decision across all agents, and what was decided lately. With an
 * `approvalId` it shows that approval's page instead, from the same lists.
 */
export function Approvals({ approvalId, onRefresh }: { approvalId?: string; /** For the badge. */ onRefresh: () => void }) {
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

  if (approvalId) {
    const a = lists.pending.find((x) => x.id === approvalId) ?? lists.recent.find((x) => x.id === approvalId);
    if (!a) {
      return (
        <div className="tasks">
          {error && <p className="error">{error}</p>}
          <p className="empty">This approval is no longer in the inbox.</p>
          <a href="#/approvals">Back to Approvals</a>
        </div>
      );
    }
    return <ApprovalPage a={a} error={error} onDecided={() => void reload()} />;
  }

  const pending = sortPending(lists.pending);
  const decided = sortDecided(lists.recent);
  return (
    <div className="tasks">
      {error && <p className="error">{error}</p>}
      <h3 className="section-label">
        Waiting for you
        {pending.length > 0 && <span className="count hot">{pending.length}</span>}
      </h3>
      {pending.length === 0 ? (
        <p className="empty">Nothing is waiting for your approval.</p>
      ) : (
        <div className="plist">
          {pending.map((a) => (
            <a key={a.id} className="prow" href={`#/approvals/${a.id}`}>
              <Monogram agent={monogramAgent(a)} size="sm" />
              <span className="prow-text">
                <strong>{a.summary}</strong>
                <small>
                  <b>{a.agentName}</b> · {originText(a)}
                </small>
              </span>
              <span className="prow-side">
                <span className="ap-age" title={dateTime(a.createdAt)}>
                  {ago(a.createdAt)}
                </span>
                <ChevronIcon className="chev" />
              </span>
            </a>
          ))}
        </div>
      )}
      {decided.length > 0 && (
        <>
          <h3 className="section-label">Decided · last 7 days</h3>
          <div className="dlist">
            {decided.map((a) => (
              <a key={a.id} className="drow" href={`#/approvals/${a.id}`}>
                <Monogram agent={monogramAgent(a)} size="xs" />
                <span className="drow-text">
                  <strong>{a.summary}</strong>
                  <small>
                    {a.agentName} · {originText(a)} · {ago(a.decidedAt ?? a.createdAt)}
                  </small>
                </span>
                {a.status !== 'pending' && <OutcomeBadge status={a.status} reason={a.reason} />}
                <ChevronIcon className="chev" />
              </a>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

const monogramAgent = (a: Approval) => ({ id: a.agentId, name: a.agentName, icon: a.agentIcon, hue: a.agentHue });
const originText = (a: Approval) => (a.origin.kind === 'chat' ? 'in chat' : `task: ${a.origin.taskTitle}`);

/** One approval on its own page, with Approve and Reject… pinned under it while it waits. */
function ApprovalPage({ a, error, onDecided }: { a: Approval; error?: string; onDecided: () => void }) {
  const [answer, setAnswer] = useState<Answer>();
  const shown = shownStatus(a.status, a.reason, answer);
  const decidedAt = a.decidedAt ?? answer?.decidedAt;
  const outcome = shown.status === 'pending' ? undefined : outcomeOf(shown.status, shown.reason);

  return (
    <>
      <div className="tasks approval-page">
        {error && <p className="error">{error}</p>}
        <div className="page-head">
          <div className="ap-who">
            <Monogram agent={monogramAgent(a)} size="sm" />
            <div className="ap-who-text">
              <strong>{a.agentName}</strong>
              <small>
                {a.origin.kind === 'chat' ? (
                  <a href={`#/a/${a.agentId}`}>in chat</a>
                ) : (
                  <a href={`#/a/${a.agentId}/tasks/${a.origin.taskId}`}>task: {a.origin.taskTitle}</a>
                )}
              </small>
            </div>
            {shown.status === 'pending' ? (
              <span className="ap-age" title={dateTime(a.createdAt)}>
                {ago(a.createdAt)}
              </span>
            ) : (
              <OutcomeBadge status={shown.status} reason={shown.reason} />
            )}
          </div>
          <h2 className="ap-summary">{a.summary}</h2>
        </div>
        {outcome && (
          <div className={`outcome-banner ${outcome.tone}`}>
            <b>{outcome.label}</b>
            {outcome.text.slice(outcome.label.length)}
            {decidedAt && <span title={dateTime(decidedAt)}> · {ago(decidedAt)}</span>}
          </div>
        )}
        <ApprovalFacts
          toolName={a.toolName}
          input={a.input}
          summary={a.summary}
          details={a.details}
          status={a.status}
          heading={false}
          agentId={a.agentId}
          screening={a.screening}
        />
      </div>
      <ApprovalDecision
        approvalId={a.id}
        status={shown.status}
        agentName={a.agentName}
        flagged={Boolean(a.screening)}
        layout="bar"
        onDecided={onDecided}
        onAnswer={setAnswer}
      />
    </>
  );
}
