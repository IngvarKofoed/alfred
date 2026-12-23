import { Fragment, useState, type ReactNode } from 'react';
import { api, type ApprovalData, type ApprovalStatus } from './api';

type Props = ApprovalData & {
  /** Where the request came from, shown above it in the inbox. */
  origin?: ReactNode;
  /** A decision was sent, or refused because things had changed; time to reload. */
  onDecided?: () => void;
};

/** One tool call that needs a decision, with its exact arguments. */
export function ApprovalCard({ approvalId, toolName, input, summary, details, status, reason, origin, onDecided }: Props) {
  const [why, setWhy] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  /** What the server answered, shown until the reloaded data says the same. */
  const [decided, setDecided] = useState<{ status: ApprovalStatus; reason?: string | null }>();
  const shown = status === 'pending' && decided ? decided : { status, reason };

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
      <div className="approval-head">
        <span>{summary}</span>
        <code className="badge">{toolName}</code>
      </div>
      {details && Object.keys(details).length > 0 && (
        <dl className="approval-details">
          {Object.entries(details).map(([key, value]) => (
            <Fragment key={key}>
              <dt>{key}</dt>
              <dd>{value}</dd>
            </Fragment>
          ))}
        </dl>
      )}
      <pre tabIndex={0}>{JSON.stringify(input, null, 2)}</pre>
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
