import type { UIMessage } from 'ai';

export type Agent = {
  id: string;
  name: string;
  instructions: string;
  provider: string;
  model: string;
  level: string;
  webAccess: boolean;
  createdAt: string;
  updatedAt: string;
};

export type AgentInput = Pick<Agent, 'name' | 'instructions' | 'provider' | 'model' | 'level' | 'webAccess'>;

export type ModelOption = { id: string; name: string; levels: string[] };
export type ProviderOption = { id: string; name: string; models: ModelOption[] };

/** One web search or page read, shown as a row in the answer. */
export type Activity = {
  kind: 'search' | 'read';
  query?: string;
  url?: string;
  state: 'running' | 'done' | 'error';
  error?: string;
};

export type Source = { url: string; title?: string };

export type StoredPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'data-activity'; id: string; data: Activity }
  | { type: 'data-sources'; id: 'sources'; data: { sources: Source[] } };

export type StoredMessage = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning: string | null;
  /** Display parts in order; null on rows saved without them. */
  parts: StoredPart[] | null;
  sources: Source[] | null;
  provider: string | null;
  model: string | null;
  level: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  error: string | null;
  createdAt: string;
};

export type MessageMeta = {
  provider?: string;
  model?: string;
  level?: string;
  inputTokens?: number;
  outputTokens?: number;
  error?: string;
};

export type ChatMessage = UIMessage<MessageMeta, { activity: Activity; sources: { sources: Source[] } }>;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: init?.body ? { 'content-type': 'application/json' } : undefined,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `${res.status} ${res.statusText}`);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

export const api = {
  models: () => request<ProviderOption[]>('/models'),
  agents: () => request<Agent[]>('/agents'),
  createAgent: (input: AgentInput) => request<Agent>('/agents', { method: 'POST', body: JSON.stringify(input) }),
  updateAgent: (id: string, patch: Partial<AgentInput>) =>
    request<Agent>(`/agents/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteAgent: (id: string) => request<void>(`/agents/${id}`, { method: 'DELETE' }),
  stopAgent: (id: string) => request<void>(`/agents/${id}/stop`, { method: 'POST' }),
  messages: async (id: string): Promise<ChatMessage[]> =>
    (await request<StoredMessage[]>(`/agents/${id}/messages`)).map(toChatMessage),
};

function toChatMessage(m: StoredMessage): ChatMessage {
  return {
    id: m.id,
    role: m.role,
    parts: m.parts ?? partsFromText(m),
    metadata: {
      provider: m.provider ?? undefined,
      model: m.model ?? undefined,
      level: m.level ?? undefined,
      inputTokens: m.inputTokens ?? undefined,
      outputTokens: m.outputTokens ?? undefined,
      error: m.error ?? undefined,
    },
  };
}

function partsFromText(m: StoredMessage): ChatMessage['parts'] {
  const parts: ChatMessage['parts'] = [];
  if (m.reasoning) parts.push({ type: 'reasoning', text: m.reasoning });
  if (m.content) parts.push({ type: 'text', text: m.content });
  return parts;
}

/** Display name of a model, falling back to its id. */
export function modelName(providers: ProviderOption[], provider?: string, model?: string): string {
  const p = providers.find((x) => x.id === provider);
  return p?.models.find((m) => m.id === model)?.name ?? model ?? '';
}
