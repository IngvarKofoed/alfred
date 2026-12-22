/**
 * Turns one answer's `streamText` events into what the chat shows and stores:
 * ordered display parts (text, reasoning, activity rows, sources), the model-facing text,
 * and the list of links the answer used. This is the one place that knows how each provider
 * reports search and page reading (docs/specs/2026-12-22-web-access.md).
 */
import type { TextStreamPart, ToolSet } from 'ai';

export type MemoryActivityAction = 'view' | 'create' | 'str_replace' | 'insert' | 'delete' | 'rename';

/**
 * One activity row in an answer: a web search or page read, a memory command, a history search,
 * or compaction before the answer (docs/specs/2026-12-22-memory-and-compaction.md).
 */
export type Activity = {
  kind: 'search' | 'read' | 'memory' | 'history' | 'compact';
  /** search, history: the query. */
  query?: string;
  /** read: the page. */
  url?: string;
  /** memory: the file (for rename, the new path). */
  path?: string;
  /** memory: the command. */
  action?: MemoryActivityAction;
  /** history: the message id read around. */
  around?: string;
  /** compact: the memory flush's one-line note of what it saved. */
  saved?: string;
  /** compact: the compactions row id. */
  summaryId?: string;
  state: 'running' | 'done' | 'error';
  error?: string;
};

export type Source = { url: string; title?: string };

/** Stored in `messages.parts`; each is a valid AI SDK UI message part. */
export type StoredPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'data-activity'; id: string; data: Activity }
  | { type: 'data-sources'; id: 'sources'; data: { sources: Source[] } };

/** The UI message data parts the backend streams (see `ChatMessage` in the frontend). */
export type ChatDataTypes = { activity: Activity; sources: { sources: Source[] } };

/**
 * Which tool calls are searches or page reads, per provider:
 * - our `web_search` key (Anthropic, OpenAI map their built-in search to it)
 * - our `fetch_page` and `url_context` keys
 * - Google built-ins reported as `server:<TOOL_TYPE>`
 */
export function classify(toolName: string): Activity['kind'] | undefined {
  const name = toolName.toLowerCase();
  if (name === 'web_search' || (name.startsWith('server:') && name.includes('search'))) return 'search';
  if (name === 'fetch_page' || name === 'url_context' || (name.startsWith('server:') && name.includes('url'))) return 'read';
  if (name === 'memory') return 'memory';
  if (name === 'search_history') return 'history';
  return undefined;
}

const MEMORY_ACTIONS: readonly string[] = ['view', 'create', 'str_replace', 'insert', 'delete', 'rename'];

/** The row's fields from a tool call's input. */
function fromInput(kind: Activity['kind'], input: unknown): Partial<Activity> {
  const o = asObject(input);
  if (kind === 'memory') {
    const action = typeof o.command === 'string' && MEMORY_ACTIONS.includes(o.command) ? (o.command as MemoryActivityAction) : undefined;
    const path = action === 'rename' ? firstString(o.new_path) : firstString(o.path);
    return { action, path };
  }
  if (kind === 'history') return { query: firstString(o.query), around: firstString(o.around) };
  return details(input);
}

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return asObject(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function firstString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value;
  if (Array.isArray(value)) return value.map(firstString).find(Boolean);
  return undefined;
}

/** Finds a query or URL in a tool's input or output, whatever the provider called it. */
function details(value: unknown): { query?: string; url?: string } {
  const o = asObject(value);
  const action = asObject(o.action); // OpenAI reports the search query in the result's action
  return {
    query: firstString(o.query) ?? firstString(o.queries) ?? firstString(action.query) ?? firstString(action.queries),
    url: firstString(o.url) ?? firstString(o.urls) ?? firstString(action.url) ?? firstString(o.finalUrl),
  };
}

function toolError(output: unknown): string | undefined {
  const o = asObject(output);
  return typeof o.error === 'string' ? o.error : undefined;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  // Provider-executed tools report errors as objects, e.g. Anthropic's
  // `{ type: 'web_search_tool_result_error', errorCode: 'max_uses_exceeded' }`.
  if (error && typeof error === 'object') {
    const o = error as Record<string, unknown>;
    for (const key of ['message', 'errorCode', 'error_code', 'error']) {
      if (typeof o[key] === 'string' && o[key]) return o[key] as string;
    }
    try {
      return JSON.stringify(error);
    } catch {
      return 'Failed';
    }
  }
  return String(error);
}

export class AnswerCollector {
  private readonly parts: StoredPart[] = [];
  private readonly textById = new Map<string, { type: 'text' | 'reasoning'; text: string }>();
  private readonly activities = new Map<string, { type: 'data-activity'; id: string; data: Activity }>();
  private readonly citedSources: Source[] = [];
  private readonly emittedSources: Source[] = [];
  private readonly readSources: Source[] = [];

  /** @param provider decides which source list counts: Anthropic's citations, or the sources others emit. */
  constructor(
    private readonly provider: string,
    private readonly emit: (part: { type: 'data-activity'; id: string; data: Activity }) => void,
  ) {}

  add(part: TextStreamPart<ToolSet>): void {
    switch (part.type) {
      case 'text-start':
      case 'reasoning-start': {
        const p = { type: part.type === 'text-start' ? ('text' as const) : ('reasoning' as const), text: '' };
        this.textById.set(`${p.type}:${part.id}`, p);
        this.parts.push(p);
        return;
      }
      case 'text-delta':
      case 'reasoning-delta': {
        const type = part.type === 'text-delta' ? 'text' : 'reasoning';
        let p = this.textById.get(`${type}:${part.id}`);
        if (!p) {
          p = { type, text: '' };
          this.textById.set(`${type}:${part.id}`, p);
          this.parts.push(p);
        }
        p.text += part.text;
        return;
      }
      case 'text-end':
        for (const c of part.citations ?? []) {
          if (c.source.sourceType === 'url') this.citedSources.push({ url: c.source.url, title: c.source.title });
        }
        return;
      case 'source':
        if (part.sourceType === 'url') this.emittedSources.push({ url: part.url, title: part.title });
        return;
      case 'tool-call': {
        const kind = classify(part.toolName);
        if (kind) this.upsert(part.toolCallId, { kind, ...fromInput(kind, part.input), state: 'running' });
        return;
      }
      case 'tool-result': {
        const kind = classify(part.toolName);
        if (!kind) return;
        const found = kind === 'search' || kind === 'read' ? details(part.output) : {};
        const error = toolError(part.output);
        const prev = this.activities.get(part.toolCallId)?.data;
        const next: Activity = {
          ...prev,
          kind,
          query: prev?.query ?? found.query,
          url: prev?.url ?? found.url,
          state: error ? 'error' : 'done',
          error: error ?? undefined,
        };
        this.upsert(part.toolCallId, next);
        if (kind === 'read' && !error && next.url) this.readSources.push({ url: next.url, title: asObject(part.output).title as string | undefined });
        return;
      }
      case 'tool-error': {
        const kind = classify(part.toolName);
        if (!kind) return;
        const prev = this.activities.get(part.toolCallId)?.data;
        this.upsert(part.toolCallId, { ...(prev ?? fromInput(kind, part.input)), kind, state: 'error', error: errorText(part.error) });
        return;
      }
      default:
        return;
    }
  }

  /** Marks rows still running as stopped (the answer was aborted or failed). */
  finishRunning(reason: string): void {
    for (const [id, a] of this.activities) {
      if (a.data.state === 'running') this.upsert(id, { ...a.data, state: 'error', error: reason });
    }
  }

  private upsert(id: string, data: Activity): void {
    const clean = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)) as Activity;
    let part = this.activities.get(id);
    if (!part) {
      part = { type: 'data-activity', id, data: clean };
      this.activities.set(id, part);
      this.parts.push(part);
    } else {
      part.data = clean;
    }
    this.emit(part);
  }

  /** Model-facing text of the whole answer: every step's text, joined with a blank line. */
  get text(): string {
    return this.joined('text');
  }

  get reasoning(): string {
    return this.joined('reasoning');
  }

  /** Links the answer used: cited ones (Anthropic) or emitted ones (others), plus pages read. */
  get sources(): Source[] {
    const used = this.provider === 'anthropic' ? this.citedSources : this.emittedSources;
    const seen = new Set<string>();
    const out: Source[] = [];
    for (const s of [...used, ...this.readSources]) {
      if (seen.has(s.url)) continue;
      seen.add(s.url);
      out.push(s.title ? { url: s.url, title: s.title } : { url: s.url });
    }
    return out;
  }

  /** Display parts in order, ending with the sources part when there are any. */
  get storedParts(): StoredPart[] {
    const parts = this.parts.filter((p) => p.type.startsWith('data-') || ('text' in p && p.text.length > 0));
    const sources = this.sources;
    return sources.length ? [...parts, { type: 'data-sources', id: 'sources', data: { sources } }] : parts;
  }

  private joined(type: 'text' | 'reasoning'): string {
    return this.parts
      .flatMap((p) => (p.type === type ? [p.text] : []))
      .filter((t) => t.trim().length > 0)
      .join('\n\n');
  }
}
