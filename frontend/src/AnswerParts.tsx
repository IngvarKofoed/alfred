import type { ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import type { Activity, ChatMessage, Source } from './api';

type Block =
  | { type: 'reasoning'; text: string }
  | { type: 'text'; text: string }
  | { type: 'activity'; activity: Activity };

/** The answer's text, reasoning and activity rows in order, followed by its sources. */
export function AnswerParts({ parts, live }: { parts: ChatMessage['parts']; live: boolean }) {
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
        if (block.type === 'activity') return <ActivityRow key={i} activity={block.activity} live={live} />;
        return (
          <div className="markdown" key={i}>
            <Markdown components={markdownComponents}>{block.text}</Markdown>
          </div>
        );
      })}
      {sources.size > 0 && (
        <div className="sources">
          <span>Sources</span>
          <ul>
            {[...sources.values()].map((source) => (
              <li key={source.url}>
                <ExternalLink href={source.url}>{source.title || parseUrl(source.url)?.hostname || source.url}</ExternalLink>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

function ActivityRow({ activity, live }: { activity: Activity; live: boolean }) {
  const { kind, query, url, state, error } = activity;
  return (
    <div className="activity">
      {kind === 'search' ? (
        <>
          Searched
          {query && (
            <>
              : <em>{query}</em>
            </>
          )}
        </>
      ) : (
        <>
          Read
          {url && (
            <>
              : <ExternalLink href={url}>{hostAndPath(url)}</ExternalLink>
            </>
          )}
        </>
      )}
      {/* A stopped answer can keep rows that never finished; only a live one is still working. */}
      {state === 'running' && live && '…'}
      {state === 'error' && <span className="activity-error"> {error || 'Failed'}</span>}
    </div>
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

const markdownComponents: Components = {
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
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
