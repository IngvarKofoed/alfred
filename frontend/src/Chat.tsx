import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport } from 'ai';
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { AnswerParts } from './AnswerParts';
import { api, modelName, type Agent, type ChatMessage, type ProviderOption } from './api';
import { levelLabel, ModelPicker, type Selection } from './ModelPicker';
import { useRefresh } from './refresh';

type Props = {
  agent: Agent;
  initialMessages: ChatMessage[];
  providers: ProviderOption[];
  onAgentChange: (agent: Agent) => void;
  /** An answer finished; it may have changed the agent's tasks. */
  onAnswered: () => void;
};

/** The agent's single, ongoing conversation. Mount with key={agent.id}. */
export function Chat({ agent, initialMessages, providers, onAgentChange, onAnswered }: Props) {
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

  const { messages, setMessages, sendMessage, status, error, stop, clearError } = useChat<ChatMessage>({
    id: agent.id,
    messages: initialMessages,
    transport,
  });

  const [input, setInput] = useState('');
  const [pickerError, setPickerError] = useState<string>();
  const bottom = useRef<HTMLDivElement>(null);
  const busy = status === 'submitted' || status === 'streaming';

  const list = useRef<HTMLDivElement>(null);
  /** Set when a reload adds messages while the user is reading further up. */
  const keepPosition = useRef(false);

  useEffect(() => {
    if (keepPosition.current) keepPosition.current = false;
    else bottom.current?.scrollIntoView({ block: 'end' });
  }, [messages, status]);

  const latest = useRef({ messages, busy, sends: 0 });
  latest.current.messages = messages;
  latest.current.busy = busy;

  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy) onAnswered();
    wasBusy.current = busy;
  }, [busy, onAnswered]);

  // Picks up messages that task runs posted. Never while an answer is streaming.
  useRefresh(async () => {
    if (latest.current.busy) return;
    const { sends } = latest.current;
    const stored = await api.messages(agent.id).catch(() => undefined);
    // Discard a response that a newer message has overtaken.
    if (!stored || latest.current.busy || latest.current.sends !== sends) return;
    const current = latest.current.messages;
    const ids = new Set(stored.map((m) => m.id));
    // Keep what the server doesn't have (yet), e.g. a stopped answer still being saved.
    const next = [...stored, ...current.filter((m) => !ids.has(m.id))];
    if (sameMessages(current, next)) return;
    const el = list.current;
    keepPosition.current = Boolean(el && el.scrollHeight - el.scrollTop - el.clientHeight > 80);
    setMessages(next);
  });

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const text = input.trim();
    if (!text || busy) return;
    clearError();
    latest.current.sends++;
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

      <div className="messages" ref={list}>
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

  if (meta?.system) {
    return (
      <div className="message assistant system-notice">
        <div className="message-label">Alfred notice{meta.taskTitle && ` · ${meta.taskTitle}`}</div>
        <AnswerParts parts={message.parts} live={false} />
      </div>
    );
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
      {meta?.taskId && (
        <div className="message-label">
          From task{meta.taskTitle && (
            <>
              : <em>{meta.taskTitle}</em>
            </>
          )}
        </div>
      )}
      <AnswerParts parts={message.parts} live={live} />
      {meta?.error && <p className="error">{meta.error}</p>}
      {footer && <div className="meta">{footer}</div>}
    </div>
  );
}

/** Whether two versions of the conversation show the same messages and text. */
function sameMessages(a: ChatMessage[], b: ChatMessage[]): boolean {
  const text = (m: ChatMessage) => m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
  return a.length === b.length && a.every((m, i) => m.id === b[i].id && text(m) === text(b[i]));
}
