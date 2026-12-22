import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport } from 'ai';
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import Markdown from 'react-markdown';
import { api, modelName, type Agent, type ChatMessage, type ProviderOption } from './api';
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
        {messages.map((m) => (
          <MessageView key={m.id} message={m} providers={providers} />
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

function MessageView({ message, providers }: { message: ChatMessage; providers: ProviderOption[] }) {
  const meta = message.metadata;
  const reasoning = message.parts.map((p) => (p.type === 'reasoning' ? p.text : '')).join('');
  const text = message.parts.map((p) => (p.type === 'text' ? p.text : '')).join('');

  if (message.role === 'user') {
    return <div className="message user">{text}</div>;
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
      {reasoning && (
        <details className="reasoning">
          <summary>Reasoning</summary>
          <div className="reasoning-text">{reasoning}</div>
        </details>
      )}
      {text && (
        <div className="markdown">
          <Markdown>{text}</Markdown>
        </div>
      )}
      {meta?.error && <p className="error">{meta.error}</p>}
      {footer && <div className="meta">{footer}</div>}
    </div>
  );
}
