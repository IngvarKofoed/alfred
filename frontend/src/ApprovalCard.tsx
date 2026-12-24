// The parts an approval is shown with. The inbox page (Approvals.tsx) and the chat card
// (AnswerParts.tsx) are two compositions of them.
import { Fragment, useState } from 'react';
import { api, modelName, type Approval, type ApprovalData, type ApprovalStatus, type ScreeningJson } from './api';
import { outcomeOf, rawOpenAtStart } from './approvals';
import { CheckIcon, ChevronIcon, CrossIcon } from './icons';
import { ScreenedText, VerdictLines, useScreeningDetail } from './Screening';

/** What the server answered to a decision: shown until the reloaded data says the same. */
export type Answer = { status: ApprovalStatus; reason?: string | null; decidedAt?: string | null };

/** The status to show: the server's answer while the data still says pending. */
export function shownStatus(status: ApprovalStatus, reason: string | null | undefined, answer?: Answer): Answer {
  return status === 'pending' && answer ? answer : { status, reason };
}

/** A decided approval's outcome as a small tinted badge. */
export function OutcomeBadge({ status, reason }: { status: Exclude<ApprovalStatus, 'pending'>; reason?: string | null }) {
  const { label, tone } = outcomeOf(status, reason);
  return (
    <span className={`badge ${tone}`}>
      {tone === 'ok' && <CheckIcon />}
      {tone === 'bad' && <CrossIcon />}
      {label}
    </span>
  );
}

type FactsProps = Pick<ApprovalData, 'toolName' | 'input' | 'summary' | 'details' | 'status' | 'screeningId'> & {
  /** Show the summary as the card's heading; the page shows it in its own head. */
  heading?: boolean;
  /** The agent the call belongs to, to load a flag's screening by `screeningId` (chat). */
  agentId?: string;
  /** A flag's screening, when the inbox sends it along. */
  screening?: ScreeningJson;
};

/** What the call would do: the summary, the connector's details and the raw call behind a toggle. */
export function ApprovalFacts({ toolName, input, summary, details, status, screeningId, heading = true, agentId, screening }: FactsProps) {
  const [raw, setRaw] = useState(() => rawOpenAtStart(status, details));
  const flagged = Boolean(screening || screeningId);
  const loaded = useScreeningDetail(agentId, screening || !flagged ? undefined : screeningId);
  const detail = screening ?? loaded.detail;

  if (flagged) {
    return (
      <div className="ap-flagged">
        <FlaggedBody
          toolName={toolName}
          details={details}
          detail={detail}
          error={loaded.error}
          modelLabel={detail ? modelName([], detail.provider, detail.model) : ''}
        />
      </div>
    );
  }

  const entries = details ? Object.entries(details) : [];
  return (
    <div className="ap-facts">
      {heading && <h3 className="ap-summary">{summary}</h3>}
      {entries.length > 0 && (
        <dl className="ap-details">
          {entries.map(([key, value]) => (
            <Fragment key={key}>
              <dt>{key}</dt>
              {isLong(value) ? (
                <>
                  <dd />
                  <dd className="long">{value}</dd>
                </>
              ) : (
                <dd>{value}</dd>
              )}
            </Fragment>
          ))}
        </dl>
      )}
      <button type="button" className="ap-raw-toggle" aria-expanded={raw} onClick={() => setRaw(!raw)}>
        <ChevronIcon />
        {raw ? 'Hide raw call' : 'Show raw call'}
      </button>
      {raw && (
        <pre className="ap-raw" tabIndex={0}>
          <span className="tool">{toolName}</span>
          {JSON.stringify(input, null, 2)}
        </pre>
      )}
    </div>
  );
}

/** A value that would squeeze into the grid's second column: it drops below its key instead. */
function isLong(value: string): boolean {
  return value.includes('\n') || value.length > 80;
}

type DecisionProps = {
  approvalId: string;
  status: ApprovalStatus;
  /** For the reject step's line: "<agent> sees your reason…". */
  agentName: string;
  /** A screener flag: Approve gives the agent the text, Reject withholds it. */
  flagged?: boolean;
  /** `bar` is pinned under the page; `inline` sits at the bottom of the chat card. */
  layout: 'bar' | 'inline';
  /** A decision was sent, or refused because things had changed; time to reload. */
  onDecided?: () => void;
  /** The server's answer, so the page or card can show it at once. */
  onAnswer: (answer: Approval) => void;
};

/** Approve, or Reject… and then a step with an optional reason and a confirming Reject. */
export function ApprovalDecision({ approvalId, status, agentName, flagged, layout, onDecided, onAnswer }: DecisionProps) {
  const [rejecting, setRejecting] = useState(false);
  const [why, setWhy] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [decided, setDecided] = useState(false);

  if (status !== 'pending' || decided) return null;

  const decide = async (approved: boolean) => {
    setBusy(true);
    setError(undefined);
    try {
      const { approval } = await api.decideApproval(approvalId, approved, approved ? undefined : why.trim() || undefined);
      setDecided(true);
      onAnswer(approval);
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy(false);
    onDecided?.();
  };

  const body = (
    <div className="ap-decision">
      {flagged && !rejecting && (
        <p className="ap-hint">Approve gives the agent the text, with today's lockdowns. Reject tells the agent you withheld it.</p>
      )}
      {error && <p className="error">{error}</p>}
      {rejecting ? (
        <div className="ap-reject">
          <label htmlFor={`why-${approvalId}`}>Reject this request?</label>
          <small>
            {flagged ? `${agentName} gets a note that you withheld the text.` : `${agentName} sees your reason and carries on without it.`}
          </small>
          <textarea
            id={`why-${approvalId}`}
            value={why}
            onChange={(e) => setWhy(e.target.value)}
            placeholder="Reason (optional)"
            autoFocus
          />
          <div className="ap-actions">
            <button type="button" disabled={busy} onClick={() => setRejecting(false)}>
              Back
            </button>
            <button type="button" className="danger-fill" disabled={busy} onClick={() => decide(false)}>
              Reject
            </button>
          </div>
        </div>
      ) : (
        <div className="ap-actions">
          <button type="button" className="reject" disabled={busy} onClick={() => setRejecting(true)}>
            Reject…
          </button>
          <button type="button" className="primary" disabled={busy} onClick={() => decide(true)}>
            Approve
          </button>
        </div>
      )}
    </div>
  );

  if (layout === 'inline') return body;
  return (
    <div className="actionbar">
      <div className="actionbar-inner">{body}</div>
    </div>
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
      {detail?.second ? (
        <div className="reason">
          <VerdictLines screening={detail} />
        </div>
      ) : (
        <p className="reason">
          <small>The screener's reason</small>
          {detail?.reason ?? details?.["Screener's reason"] ?? ''}
        </p>
      )}
      {error && <p className="error">{error}</p>}
      {!detail && !error && <p className="empty">Loading the text…</p>}
      {detail &&
        (detail.text === null ? <p className="empty">The text is no longer stored.</p> : <ScreenedText screening={detail} fold />)}
    </>
  );
}
