import { createContext, useContext, useState, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import { shownUrl, type Activity, type ApprovalData, type ChatMessage, type Source } from './api';
import { ApprovalDecision, ApprovalFacts, OutcomeBadge, shownStatus, type Answer } from './ApprovalCard';
import { outcomeOf } from './approvals';
import { fileName } from './format';
import { ApprovalsIcon, ChevronIcon } from './icons';
import { groupBySite, siteLabel } from './sources';

type Block =
  | { type: 'reasoning'; text: string }
  | { type: 'text'; text: string }
  | { type: 'activity'; activity: Activity }
  | { type: 'approval'; approval: ApprovalData };

/** The answer's text, reasoning and activity rows in order, followed by its sources. */
export function AnswerParts({
  agentId,
  agentName = 'The agent',
  parts,
  live,
  onDecided,
}: {
  agentId: string;
  /** For the reject step's line on an approval card. A task run's page doesn't pass it. */
  agentName?: string;
  parts: ChatMessage['parts'];
  live: boolean;
  /** An approval in this answer was decided, or turned out to be decided already. */
  onDecided?: () => void;
}) {
  const blocks: Block[] = [];
  const sources = new Map<string, Source>();

  // Other part types (step starts, raw tool calls, source-url) are not shown.
  for (const part of parts) {
    if (part.type === 'reasoning' && part.text) {
      const last = blocks[blocks.length - 1];
      if (last?.type === 'reasoning') last.text += `\n\n${part.text}`;
      else blocks.push({ type: 'reasoning', text: part.text });
    } else if (part.type === 'text' && part.text) {
      blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'data-activity') {
      blocks.push({ type: 'activity', activity: part.data });
    } else if (part.type === 'data-approval') {
      blocks.push({ type: 'approval', approval: part.data });
    } else if (part.type === 'data-sources') {
      for (const source of part.data.sources) sources.set(source.url, source);
    }
  }

  return (
    <>
      {blocks.map((block, i) => {
        if (block.type === 'reasoning') {
          return (
            <details className="reasoning" key={i}>
              <summary>Reasoning</summary>
              <div className="reasoning-text">{block.text}</div>
            </details>
          );
        }
        if (block.type === 'activity') return <ActivityRow key={i} agentId={agentId} activity={block.activity} live={live} />;
        if (block.type === 'approval') {
          return (
            <ChatApproval
              key={block.approval.approvalId}
              approval={block.approval}
              agentId={agentId}
              agentName={agentName}
              onDecided={onDecided}
            />
          );
        }
        return (
          <div className="markdown" key={i}>
            <Markdown components={markdownComponents}>{block.text}</Markdown>
          </div>
        );
      })}
      {sources.size > 0 && <SourcesLine sources={groupBySite([...sources.values()])} />}
    </>
  );
}

const SHOWN_SITES = 3;

/** One link per site; past three, the rest sit behind "+N more", which stays open once tapped. */
function SourcesLine({ sources }: { sources: Source[] }) {
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? sources : sources.slice(0, SHOWN_SITES);
  const hidden = sources.length - shown.length;
  return (
    <div className="sources">
      <span>Sources</span>
      <ul>
        {shown.map((source) => (
          <li key={source.url}>
            <ExternalLink href={source.url}>{siteLabel(source)}</ExternalLink>
          </li>
        ))}
        {hidden > 0 && (
          <li>
            <button type="button" className="more" onClick={() => setShowAll(true)}>
              +{hidden} more
            </button>
          </li>
        )}
      </ul>
    </div>
  );
}

/**
 * An approval in the chat: a card headed "Needs your approval" while it waits, then one row with
 * its outcome that opens in place.
 */
function ChatApproval({
  approval,
  agentId,
  agentName,
  onDecided,
}: {
  approval: ApprovalData;
  agentId: string;
  agentName: string;
  onDecided?: () => void;
}) {
  const [answer, setAnswer] = useState<Answer>();
  const [open, setOpen] = useState(false);
  const shown = shownStatus(approval.status, approval.reason, answer);
  const facts = (
    <ApprovalFacts
      toolName={approval.toolName}
      input={approval.input}
      summary={approval.summary}
      details={approval.details}
      status={shown.status}
      screeningId={approval.screeningId}
      heading={shown.status === 'pending'}
      agentId={agentId}
    />
  );

  if (shown.status === 'pending') {
    return (
      <section className="ap pending">
        <div className="ap-body">
          <div className="ap-kicker">
            <ApprovalsIcon />
            Needs your approval
          </div>
          {facts}
          <ApprovalDecision
            approvalId={approval.approvalId}
            status={shown.status}
            agentName={agentName}
            flagged={Boolean(approval.screeningId)}
            layout="inline"
            onDecided={onDecided}
            onAnswer={setAnswer}
          />
        </div>
      </section>
    );
  }

  const outcome = outcomeOf(shown.status, shown.reason);
  return (
    <div className="dlist">
      <button type="button" className="drow" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="drow-text">
          <strong>{approval.summary}</strong>
        </span>
        <OutcomeBadge status={shown.status} reason={shown.reason} />
        <ChevronIcon className="chev" />
      </button>
      {open && (
        <div className="dopen">
          <div className={outcome.tone === 'bad' ? 'outcome bad' : 'outcome'}>
            <b>{outcome.label}</b>
            {outcome.text.slice(outcome.label.length)}
          </div>
          {facts}
        </div>
      )}
    </div>
  );
}

const SCREENED_NOTES = {
  passed: 'screened: passed',
  flagged: 'screened: flagged',
  withheld: 'withheld by you',
} as const;

function ActivityRow({ agentId, activity, live }: { agentId: string; activity: Activity; live: boolean }) {
  const { kind, state, error, saved, fileId, caption, openBrowser } = activity;
  // A stopped answer can keep rows that never finished; only a live one is still working.
  const working = state === 'running' && live ? '…' : '';
  const failure = state === 'error' && <span className="activity-error"> {error || 'Failed'}</span>;

  if (kind === 'compact') {
    if (state === 'error') return <div className="activity">{failure}</div>;
    return (
      <div className="activity">
        {state === 'running' ? `Summarizing earlier conversation${working}` : 'Summarized earlier conversation'}
        {state === 'done' && saved && saved !== 'nothing' && <div>Saved to memory before summarizing: {saved}</div>}
      </div>
    );
  }

  return (
    <div className="activity">
      <ActivityLabel activity={activity} />
      {activity.screened && <span> · {SCREENED_NOTES[activity.screened]}</span>}
      {activity.outgoing === 'passed' && <span> · outgoing: passed</span>}
      {working}
      {failure}
      {fileId && <ShownImage url={shownUrl(agentId, fileId)} alt={caption || activity.detail} caption={caption} />}
      {openBrowser && state === 'done' && (
        <div>
          <a className="open-browser" href={`#/a/${agentId}/browser`}>
            Open browser
          </a>
        </div>
      )}
    </div>
  );
}

/** An image the agent showed: stored by Alfred, unlike markdown images, so it is loaded. */
function ShownImage({ url, alt, caption }: { url: string; alt?: string; caption?: string }) {
  return (
    <figure className="shown">
      <a href={url} target="_blank" rel="noopener noreferrer">
        <img src={url} alt={alt ?? 'Image'} loading="lazy" />
      </a>
      {caption && <figcaption>{caption}</figcaption>}
    </figure>
  );
}

function ActivityLabel({ activity }: { activity: Activity }) {
  const { kind, query, url, path, action, around } = activity;
  if (kind === 'memory') {
    const verb =
      action === 'view'
        ? 'Read memory'
        : action === 'delete'
          ? 'Deleted from memory'
          : action === 'rename'
            ? 'Renamed in memory'
            : 'Updated memory';
    return <Detail label={verb}>{path && fileName(path)}</Detail>;
  }
  if (kind === 'history') {
    return around ? <>Read earlier messages</> : <Detail label="Searched history">{query}</Detail>;
  }
  if (kind === 'computer') {
    const { label, detail, exitCode } = activity;
    return (
      <>
        <Detail label={label ?? 'Used the computer'}>{detail}</Detail>
        {typeof exitCode === 'number' && (
          <span className={exitCode === 0 ? undefined : 'activity-exit-failed'}> — exit {exitCode}</span>
        )}
      </>
    );
  }
  if (kind === 'browser') return <Detail label={activity.label ?? 'Used the browser'}>{activity.detail}</Detail>;
  if (kind === 'connector') return <Detail label={activity.label ?? 'Used a connector'}>{activity.detail}</Detail>;
  if (kind === 'search') return <Detail label="Searched">{query}</Detail>;
  return <Detail label="Read">{url && <ExternalLink href={url}>{hostAndPath(url)}</ExternalLink>}</Detail>;
}

/** "Label: detail", or just the label without one. */
function Detail({ label, children }: { label: string; children?: ReactNode }) {
  if (!children) return <>{label}</>;
  return (
    <>
      {label}: <em>{children}</em>
    </>
  );
}

/** A link that opens in a new tab. Anything but http(s) is shown as plain text. */
function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  const protocol = parseUrl(href)?.protocol;
  if (protocol !== 'http:' && protocol !== 'https:') return <>{children}</>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

/** Set inside a markdown link, where an image can't become a second link. */
const InLink = createContext(false);

/**
 * Stands in for every markdown image. Images are never loaded: fetching one sends its URL,
 * which could carry private data, with no tool call to approve.
 */
function ImageLink({ src, alt }: { src?: string; alt?: string }) {
  const inLink = useContext(InLink);
  const label = alt || 'image';
  const text = src ? `${label} (${src})` : label;
  if (inLink || !src) return <>{text}</>;
  return <ExternalLink href={src}>{text}</ExternalLink>;
}

const markdownComponents: Components = {
  a: ({ node: _node, ...props }) => (
    <InLink value={true}>
      <a {...props} target="_blank" rel="noopener noreferrer" />
    </InLink>
  ),
  img: ({ src, alt }) => <ImageLink src={typeof src === 'string' ? src : undefined} alt={alt} />,
};

function parseUrl(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

function hostAndPath(url: string): string {
  const parsed = parseUrl(url);
  if (!parsed?.host) return url;
  return parsed.host + (parsed.pathname === '/' ? '' : parsed.pathname);
}
