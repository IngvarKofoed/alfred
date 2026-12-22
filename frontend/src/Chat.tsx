import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport } from 'ai';
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import {
  api,
  modelName,
  type Activity,
  type Agent,
  type ChatMessage,
  type ProviderOption,
  type Source,
} from './api';
import { levelLabel, ModelPicker, type Selection } from './ModelPicker';

type Props = {
  agent: Agent;
  initialMessages: ChatMessage[];
  providers: ProviderOption[];
  onAgentChange: (agent: Agent) => void;
};

/** The agent's single, ongoing conversation. Mount with key={agent.id}. */
export function Chat({ agent, initialMessages, providers, onAgentChange }: Props) {
  const transport = useMemo(
    () =>
      new DefaultChatTransport<ChatMessage>({
        api: `/api/agents/${agent.id}/chat`,
        // The server holds the history; send only the new message.
        prepareSendMessagesRequest: ({ messages }) => {
          const last = messages[messages.length - 1];
          const text = last.parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
          return { body: { id: last.id, text } };
        },
      }),
    [agent.id],
  );

  const { messages, sendMessage, status, error, stop, clearError } = useChat<ChatMessage>({
    id: agent.id,
    messages: initialMessages,
    transport,
  });

  const [input, setInput] = useState('');
  const [pickerError, setPickerError] = useState<string>();
  const bottom = useRef<HTMLDivElement>(null);
  const busy = status === 'submitted' || status === 'streaming';

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [messages, status]);

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const text = input.trim();
    if (!text || busy) return;
    clearError();
    void sendMessage({ text });
    setInput('');
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  const changeModel = async (sel: Selection) => {
    setPickerError(undefined);
    try {
      onAgentChange(await api.updateAgent(agent.id, sel));
    } catch (err) {
      setPickerError((err as Error).message);
    }
  };

  return (
    <div className="chat">
      <div className="chat-toolbar">
        <ModelPicker compact providers={providers} value={agent} onChange={changeModel} disabled={busy} />
        {pickerError && <span className="error">{pickerError}</span>}
      </div>

      <div className="messages">
        {messages.length === 0 && <p className="empty">This is the start of your conversation with {agent.name}.</p>}
        {messages.map((m, i) => (
          <MessageView key={m.id} message={m} providers={providers} live={busy && i === messages.length - 1} />
        ))}
        {status === 'submitted' && <div className="message assistant pending">…</div>}
        {error && <p className="error">{error.message}</p>}
        <div ref={bottom} />
      </div>

      <form className="composer" onSubmit={submit}>
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={`Message ${agent.name}`}
          rows={1}
        />
        {busy ? (
          <button
            type="button"
            onClick={() => {
              // Stop the generation on the server too; closing the stream alone lets it run on.
              api.stopAgent(agent.id).catch(() => undefined);
              void stop();
            }}
          >
            Stop
          </button>
        ) : (
          <button type="submit" className="primary" disabled={!input.trim()}>
            Send
          </button>
        )}
      </form>
    </div>
  );
}

type MessageViewProps = {
  message: ChatMessage;
  providers: ProviderOption[];
  /** The answer is still being streamed. */
  live: boolean;
};

function MessageView({ message, providers, live }: MessageViewProps) {
  const meta = message.metadata;

  if (message.role === 'user') {
    return <div className="message user">{message.parts.map((p) => (p.type === 'text' ? p.text : '')).join('')}</div>;
  }

  const tokens =
    meta?.inputTokens != null && meta.outputTokens != null
      ? `${meta.inputTokens.toLocaleString()} in · ${meta.outputTokens.toLocaleString()} out`
      : undefined;
  const footer = [modelName(providers, meta?.provider, meta?.model), meta?.level && levelLabel(meta.level), tokens]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="message assistant">
      <AnswerParts parts={message.parts} live={live} />
      {meta?.error && <p className="error">{meta.error}</p>}
      {footer && <div className="meta">{footer}</div>}
    </div>
  );
}

type Block =
  | { type: 'reasoning'; text: string }
  | { type: 'text'; text: string }
  | { type: 'activity'; activity: Activity };

/** The answer's text, reasoning and activity rows in order, followed by its sources. */
function AnswerParts({ parts, live }: { parts: ChatMessage['parts']; live: boolean }) {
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
