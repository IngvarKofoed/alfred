import { Fragment, useState, type ReactNode } from 'react';
import { api, modelName, type ApprovalData, type ApprovalStatus, type ScreeningJson } from './api';
import { ScreenedText, useScreeningDetail } from './Screening';

type Props = ApprovalData & {
  /** Where the request came from, shown above it in the inbox. */
  origin?: ReactNode;
  /** A decision was sent, or refused because things had changed; time to reload. */
  onDecided?: () => void;
  /** The agent the call belongs to, to load a flag's screening by `screeningId` (chat). */
  agentId?: string;
  /** A flag's screening, when the inbox sends it along. */
  screening?: ScreeningJson;
};

/** One tool call that needs a decision, with its exact arguments. */
export function ApprovalCard({
  approvalId,
  toolName,
  input,
  summary,
  details,
  status,
  reason,
  origin,
  onDecided,
  agentId,
  screeningId,
  screening,
}: Props) {
  const [why, setWhy] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  /** What the server answered, shown until the reloaded data says the same. */
  const [decided, setDecided] = useState<{ status: ApprovalStatus; reason?: string | null }>();
  const shown = status === 'pending' && decided ? decided : { status, reason };
  const flagged = Boolean(screening || screeningId);
  const loaded = useScreeningDetail(agentId, screening ? undefined : screeningId);
  const detail = screening ?? loaded.detail;

  const decide = async (approved: boolean) => {
    setBusy(true);
    setError(undefined);
    try {
      const { approval } = await api.decideApproval(approvalId, approved, approved ? undefined : why.trim() || undefined);
      setDecided(approval);
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy(false);
    onDecided?.();
  };

  return (
    <section className="approval">
      {origin && <div className="approval-origin">{origin}</div>}
      {flagged ? (
        <FlaggedBody
          toolName={toolName}
          details={details}
          detail={detail}
          error={loaded.error}
          modelLabel={detail ? modelName([], detail.provider, detail.model) : ''}
        />
      ) : (
        <div className="approval-head">
          <span>{summary}</span>
          <code className="badge">{toolName}</code>
        </div>
      )}
      {!flagged && details && Object.keys(details).length > 0 && (
        <dl className="approval-details">
          {Object.entries(details).map(([key, value]) => (
            <Fragment key={key}>
              <dt>{key}</dt>
              <dd>{value}</dd>
            </Fragment>
          ))}
        </dl>
      )}
      {!flagged && <pre tabIndex={0}>{JSON.stringify(input, null, 2)}</pre>}
      {shown.status === 'pending' ? (
        <div className="approval-actions">
          <button type="button" className="primary" disabled={busy} onClick={() => decide(true)}>
            Approve
          </button>
          <button type="button" disabled={busy} onClick={() => decide(false)}>
            Reject
          </button>
          <input
            value={why}
            onChange={(e) => setWhy(e.target.value)}
            placeholder="Reason for rejecting (optional)"
            aria-label="Reason for rejecting"
          />
          {flagged && (
            <small className="after">
              Approve gives the agent the text, with today's lockdowns. Reject tells the agent you withheld it.
            </small>
          )}
        </div>
      ) : (
        <div className={shown.status === 'failed' ? 'approval-outcome activity-error' : 'approval-outcome'}>
          {outcome(shown.status, shown.reason)}
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

/** "text", "page" or "email", for the question on a flagged card. */
function noun(toolName: string): string {
  if (toolName === 'fetch_page' || toolName.startsWith('browser_')) return 'page';
  if (toolName.startsWith('email_')) return 'email';
  return 'text';
}

function FlaggedBody({
  toolName,
  details,
  detail,
  error,
  modelLabel,
}: {
  toolName: string;
  details?: Record<string, string> | null;
  detail?: ScreeningJson;
  error?: string;
  modelLabel: string;
}) {
  const passed = detail ? detail.chunkVerdicts.filter((c) => c.verdict === 'pass').length : 0;
  return (
    <>
      <div className="approval-head">
        <span className="flag-label">Flagged by the screener</span>
        <code className="badge">{toolName}</code>
      </div>
      <strong>Give the agent this {noun(toolName)}?</strong>
      <dl className="approval-details">
        {details?.Source && (
          <>
            <dt>Source</dt>
            <dd>{details.Source}</dd>
          </>
        )}
        {detail && (
          <>
            <dt>Screened by</dt>
            <dd>
              {modelLabel} · {passed} of {detail.chunks} {detail.chunks === 1 ? 'part' : 'parts'} passed
            </dd>
          </>
        )}
      </dl>
      <p className="reason">
        <small>The screener's reason</small>
        {detail?.reason ?? details?.["Screener's reason"] ?? ''}
      </p>
      {error && <p className="error">{error}</p>}
      {!detail && !error && <p className="empty">Loading the text…</p>}
      {detail &&
        (detail.text === null ? <p className="empty">The text is no longer stored.</p> : <ScreenedText screening={detail} fold />)}
    </>
  );
}

function outcome(status: Exclude<ApprovalStatus, 'pending'>, reason?: string | null): string {
  switch (status) {
    case 'approved':
      return 'Approved';
    case 'rejected':
      return reason ? `Rejected: ${reason}` : 'Rejected';
    case 'expired':
      return 'Expired';
    case 'cancelled':
      return 'Cancelled';
    case 'executing':
      return 'Running…';
    case 'done':
      return 'Done';
    case 'failed':
      return reason ? `Failed: ${reason}` : 'Failed';
    case 'refused':
      return reason ? `Refused: ${reason}` : 'Refused';
  }
}
