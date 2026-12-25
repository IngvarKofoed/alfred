import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport } from 'ai';
import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { AnswerParts } from './AnswerParts';
import { api, modelName, type Agent, type ChatMessage, type Compaction, type ProviderOption, type SttProvider } from './api';
import { MicIcon, XIcon } from './icons';
import { levelLabel } from './ModelPicker';
import { formatElapsed } from './recorder';
import { useRefresh } from './refresh';
import { useRecorder } from './useRecorder';

type Props = {
  agent: Agent;
  initialMessages: ChatMessage[];
  initialCompactions: Compaction[];
  providers: ProviderOption[];
  /** An answer finished; it may have changed the agent's tasks. */
  onAnswered: () => void;
};

/** The agent's single, ongoing conversation. Mount with key={agent.id}. */
export function Chat({ agent, initialMessages, initialCompactions, providers, onAnswered }: Props) {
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

  const [compactions, setCompactions] = useState(initialCompactions);
  const [input, setInput] = useState('');
  const bottom = useRef<HTMLDivElement>(null);
  const busy = status === 'submitted' || status === 'streaming';

  const list = useRef<HTMLDivElement>(null);
  /** Set when a reload adds messages while the user is reading further up. */
  const keepPosition = useRef(false);
  /** Whether the list is scrolled to the end, so images that load late don't push it out of view. */
  const atBottom = useRef(true);

  useEffect(() => {
    if (keepPosition.current) keepPosition.current = false;
    else bottom.current?.scrollIntoView({ block: 'end' });
  }, [messages, status]);

  const latest = useRef({ messages, busy, sends: 0 });
  latest.current.messages = messages;
  latest.current.busy = busy;
  /** Numbers the reloads, so a slow response can't replace a newer one. */
  const reloads = useRef({ started: 0, applied: 0 });

  // Picks up messages that task runs posted, and new summaries. Never while an answer is streaming.
  const reload = async () => {
    if (latest.current.busy) return;
    const { sends } = latest.current;
    const seq = ++reloads.current.started;
    const [stored, summaries] = await Promise.all([
      api.messages(agent.id).catch(() => undefined),
      api.compactions(agent.id).catch(() => undefined),
    ]);
    if (summaries) setCompactions(summaries);
    // Discard a response that a newer message has overtaken.
    if (!stored || latest.current.busy || latest.current.sends !== sends) return;
    if (seq < reloads.current.applied) return;
    reloads.current.applied = seq;
    const current = latest.current.messages;
    const ids = new Set(stored.map((m) => m.id));
    // Keep what the server doesn't have (yet), e.g. a stopped answer still being saved.
    const next = [...stored, ...current.filter((m) => !ids.has(m.id))];
    if (sameMessages(current, next)) return;
    const el = list.current;
    keepPosition.current = Boolean(el && el.scrollHeight - el.scrollTop - el.clientHeight > 80);
    setMessages(next);
  };
  useRefresh(reload);

  // A paused or resuming answer isn't streamed, so poll until it is done. Any message counts:
  // a task may have posted after the waiting answer.
  // An answer the server started by itself (after Return Control in the browser it posts a user
  // message and answers it) isn't streamed either: a last message from the user, with no
  // answer of ours on its way, means one is coming.
  const waiting =
    messages.some((m) => m.metadata?.status && m.metadata.status !== 'done') ||
    (!busy && messages.at(-1)?.role === 'user');
  const poll = useRef(reload);
  poll.current = reload;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => {
      if (!document.hidden) void poll.current();
    }, 2000);
    return () => clearInterval(timer);
  }, [waiting]);

  // The continued answer may have changed the agent's tasks.
  const wasWaiting = useRef(waiting);
  useEffect(() => {
    if (wasWaiting.current && !waiting) onAnswered();
    wasWaiting.current = waiting;
  }, [waiting, onAnswered]);

  const onDecided = () => {
    // For the approvals badge.
    onAnswered();
    void reload();
  };

  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy) {
      onAnswered();
      // The answer may have compacted the conversation; placing the divider needs the stored times.
      void reload();
    }
    wasBusy.current = busy;
  }, [busy, onAnswered]);

  const send = (text: string) => {
    clearError();
    setVoiceError(undefined);
    latest.current.sends++;
    void sendMessage({ text });
  };

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const text = input.trim();
    // Not while recording or transcribing: an answer would start under the recording.
    if (!text || busy || recorder.state !== 'idle') return;
    send(text);
    setInput('');
  };

  // The mic shows only when the agent's voice model is one the server still offers.
  const [stt, setStt] = useState<SttProvider[]>([]);
  useEffect(() => {
    api.sttModels().then(setStt, () => undefined);
  }, []);
  const voice =
    Boolean(agent.sttProvider && agent.sttModel) &&
    stt.some((p) => p.id === agent.sttProvider && p.models.some((m) => m.id === agent.sttModel));
  const [voiceError, setVoiceError] = useState<string>();
  const recorder = useRecorder({
    agentId: agent.id,
    onText: (text) => {
      // A transcript with nothing in it is as good as nothing said.
      if (!text.trim()) return setVoiceError('No speech was heard.');
      // An answer began meanwhile (not from this box: Send is blocked while recording). Keep the
      // paid-for transcript in the box to send when it ends, rather than dropping it.
      if (latest.current.busy) return setInput((typed) => (typed.trim() ? `${typed.trimEnd()} ${text.trim()}` : text.trim()));
      send(text.trim());
    },
    onError: setVoiceError,
  });

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  const dividers = dividerPositions(messages, compactions);

  return (
    <div className="chat">
      <div
        className="messages"
        ref={list}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 80;
        }}
        onLoadCapture={() => {
          if (atBottom.current) bottom.current?.scrollIntoView({ block: 'end' });
        }}
      >
        {messages.length === 0 && <p className="empty">This is the start of your conversation with {agent.name}.</p>}
        {messages.map((m, i) => (
          <Fragment key={m.id}>
            {dividers.get(i)?.map((c) => <Divider key={c.id} compaction={c} />)}
            <MessageView
              agentId={agent.id}
              agentName={agent.name}
              message={m}
              providers={providers}
              live={(busy && i === messages.length - 1) || m.metadata?.status === 'resuming'}
              onDecided={onDecided}
            />
          </Fragment>
        ))}
        {dividers.get(messages.length)?.map((c) => <Divider key={c.id} compaction={c} />)}
        {status === 'submitted' && <div className="message assistant pending">…</div>}
        {voiceError && !error && <p className="error">{voiceError}</p>}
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
        {voice && !busy && recorder.state === 'idle' && (
          <button
            type="button"
            className="mic"
            aria-label="Record a voice message"
            onClick={() => {
              setVoiceError(undefined);
              void recorder.start();
            }}
          >
            <MicIcon size={20} />
          </button>
        )}
        {/* Once started, a recording keeps its controls even if an answer begins. */}
        {voice && recorder.state === 'recording' && (
          <>
            <button type="button" className="mic recording" aria-label="Stop and send" onClick={recorder.stopAndSend}>
              <span className="rec-dot" aria-hidden="true" />
              {formatElapsed(recorder.elapsed)}
            </button>
            <button type="button" className="mic-cancel" aria-label="Discard the recording" onClick={recorder.cancel}>
              <XIcon size={18} />
            </button>
          </>
        )}
        {voice && recorder.state === 'transcribing' && (
          <button type="button" className="mic" disabled aria-label="Transcribing">
            <span className="spinner" aria-hidden="true" />
          </button>
        )}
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
          <button type="submit" className="primary" disabled={!input.trim() || recorder.state !== 'idle'}>
            Send
          </button>
        )}
      </form>
    </div>
  );
}

type MessageViewProps = {
  agentId: string;
  agentName: string;
  message: ChatMessage;
  providers: ProviderOption[];
  /** The answer is still being streamed. */
  live: boolean;
  onDecided: () => void;
};

function MessageView({ agentId, agentName, message, providers, live, onDecided }: MessageViewProps) {
  const meta = message.metadata;

  if (message.role === 'user') {
    return <div className="message user">{message.parts.map((p) => (p.type === 'text' ? p.text : '')).join('')}</div>;
  }

  if (meta?.system) {
    return (
      <div className="message assistant system-notice">
        <div className="message-label">Alfred notice{meta.taskTitle && ` · ${meta.taskTitle}`}</div>
        <AnswerParts agentId={agentId} agentName={agentName} parts={message.parts} live={false} />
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
      <AnswerParts agentId={agentId} agentName={agentName} parts={message.parts} live={live} onDecided={onDecided} />
      {meta?.status === 'resuming' && <div className="activity">Working…</div>}
      {meta?.error && <p className="error">{meta.error}</p>}
      {footer && <div className="meta">{footer}</div>}
    </div>
  );
}

function Divider({ compaction }: { compaction: Compaction }) {
  return (
    <details className="compaction">
      <summary>Earlier messages summarized</summary>
      {compaction.saved && compaction.saved !== 'nothing' && (
        <div className="compaction-saved">Saved to memory before summarizing: {compaction.saved}</div>
      )}
      <div className="compaction-summary">{compaction.summary}</div>
    </details>
  );
}

/**
 * Where each summary's divider goes: before the first message newer than what it covers,
 * by message index (`messages.length` for the end).
 */
function dividerPositions(messages: ChatMessage[], compactions: Compaction[]): Map<number, Compaction[]> {
  const out = new Map<number, Compaction[]>();
  if (!messages.length) return out;
  for (const c of compactions) {
    const through = Date.parse(c.throughCreatedAt);
    // A message without a time was written in this browser just now.
    let i = messages.findIndex((m) => !m.metadata?.createdAt || Date.parse(m.metadata.createdAt) > through);
    if (i < 0) i = messages.length;
    out.set(i, [...(out.get(i) ?? []), c]);
  }
  return out;
}

/** Whether two versions of the conversation show the same messages, parts and status, with the same known times. */
function sameMessages(a: ChatMessage[], b: ChatMessage[]): boolean {
  const shown = (m: ChatMessage) =>
    JSON.stringify([m.parts, m.metadata?.status, m.metadata?.error, Boolean(m.metadata?.createdAt)]);
  return a.length === b.length && a.every((m, i) => m.id === b[i].id && shown(m) === shown(b[i]));
}
