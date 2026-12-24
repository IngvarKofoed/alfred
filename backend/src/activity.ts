/**
 * Turns one answer's `streamText` events into what the chat shows and stores:
 * ordered display parts (text, reasoning, activity rows, sources), the model-facing text,
 * and the list of links the answer used. This is the one place that knows how each provider
 * reports search and page reading (docs/specs/2026-12-22-web-access.md).
 */
import type { TextStreamPart, ToolSet } from 'ai';
import { browserActivity, isBrowserTool } from './browser/names.js';
import { isWorkspaceTool, workspaceActivity } from './computer/workspace.js';
import { connectorOfTool } from './connectors/index.js';
import type { ApprovalStatus } from './db/schema.js';
import { summarize } from './risk.js';

export type MemoryActivityAction = 'view' | 'create' | 'str_replace' | 'insert' | 'delete' | 'rename';

/**
 * One activity row in an answer: a web search or page read, a memory command, a history search,
 * or compaction before the answer (docs/specs/2026-12-22-memory-and-compaction.md).
 */
export type Activity = {
  kind: 'search' | 'read' | 'memory' | 'history' | 'compact' | 'connector' | 'computer' | 'browser';
  /**
   * connector: what the call did, e.g. "Read calendar" (docs/specs/2026-12-23-connectors.md).
   * computer: `Ran`, `Wrote`, `Read`, `Listed` (docs/specs/2026-12-23-agent-computers.md) or
   * `Showed` (docs/specs/2026-12-23-workspace-files.md).
   * browser: `Opened`, `Read the page`, `Clicked`, `Typed into`, `Pressed`, `Tabs` or
   * `Asked you to take over` (docs/specs/2026-12-23-agent-browser.md) or `Shared the browser`.
   */
  label?: string;
  /**
   * connector: e.g. the dates read or the event's title. computer: the path, or the command's first
   * 80 characters. browser: the host opened, the element's name, the key, or the reason.
   */
  detail?: string;
  /** computer, Ran: the command's exit code. */
  exitCode?: number;
  /** computer, Showed: the image, served by `GET /api/agents/:id/shown/:fileId`. */
  fileId?: string;
  /** computer, Showed: the caption, shown under the image as plain text. */
  caption?: string;
  /** browser, `Asked you to take over` and `Shared the browser`: an "Open browser" button in the chat. */
  openBrowser?: boolean;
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
  /**
   * The screening experiment (docs/specs/2026-12-24-screen-untrusted-text-before-the-agent-r.md):
   * the screener's verdict on this call's result, or `withheld` after the user rejected a flag.
   */
  screened?: 'passed' | 'flagged' | 'withheld';
  /** Screen outgoing (docs/specs/2026-12-24-safe-zone-for-screened-agents.md): the call's URL, text or command passed the check. */
  outgoing?: 'passed';
};

export type Source = { url: string; title?: string };

/** A tool call waiting for, or decided by, the user (docs/specs/2026-12-22-tool-risk-and-approvals.md). */
export type ApprovalPartData = {
  approvalId: string;
  toolName: string;
  input: unknown;
  summary: string;
  /** Facts a connector looked up for the card (docs/specs/2026-12-23-connectors.md). */
  details?: Record<string, string> | null;
  status: ApprovalStatus;
  reason?: string | null;
  /** A result the screener flagged: the card loads it from `GET /api/agents/:id/screenings/:screeningId`. */
  screeningId?: string;
};

/** What the gate decided about a call before asking: a connector's card, or its refusal. */
export type CallNotes = {
  card: (toolCallId: string) => { summary: string; details?: Record<string, string> } | undefined;
  refusal: (toolCallId: string) => string | undefined;
  /** The screener's verdict on a call's result, when it was screened. */
  screened?: (toolCallId: string) => 'passed' | 'flagged' | undefined;
  /** The outgoing check's pass on a call, when it was checked. */
  outgoing?: (toolCallId: string) => 'passed' | undefined;
};

export type ActivityPart = { type: 'data-activity'; id: string; data: Activity };
export type ApprovalPart = { type: 'data-approval'; id: string; data: ApprovalPartData };
/** Parts streamed to the chat as they change. */
export type LivePart = ActivityPart | ApprovalPart;

/** Stored in `messages.parts`; each is a valid AI SDK UI message part. */
export type StoredPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | ActivityPart
  | ApprovalPart
  | { type: 'data-sources'; id: 'sources'; data: { sources: Source[] } };

/** The UI message data parts the backend streams (see `ChatMessage` in the frontend). */
export type ChatDataTypes = { activity: Activity; approval: ApprovalPartData; sources: { sources: Source[] } };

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
  /** Google only: this step's `source` parts, kept for when its grounding metadata has no supports. */
  private stepSources: Source[] = [];
  private readonly readSources: Source[] = [];
  /** Sources of the part of the answer before a pause. */
  private readonly earlierSources: Source[] = [];

  /**
   * @param provider picks how cited links are found: `text-end` citations for every provider, and for
   *   Google the grounding supports in each step's metadata (Gemini puts no citations on `text-end`).
   * @param initial the stored parts of the answer so far, when it continues after a pause: new parts
   *   are added after them, and activity rows of calls that waited for approval are updated in place.
   */
  constructor(
    private readonly provider: string,
    private readonly emit: (part: LivePart) => void,
    initial: StoredPart[] = [],
    private readonly notes?: CallNotes,
  ) {
    for (const p of initial) {
      if (p.type === 'data-sources') {
        this.earlierSources.push(...p.data.sources);
      } else if (p.type === 'data-activity') {
        const copy = { ...p, data: { ...p.data } };
        this.activities.set(p.id, copy);
        this.parts.push(copy);
      } else {
        this.parts.push(p.type === 'data-approval' ? { ...p, data: { ...p.data } } : { ...p });
      }
    }
  }

  add(part: TextStreamPart<ToolSet>): void {
    this.addPart(part);
    if (part.type !== 'tool-result') return;
    const screened = this.notes?.screened?.(part.toolCallId);
    const outgoing = this.notes?.outgoing?.(part.toolCallId);
    const row = (screened || outgoing) && this.activities.get(part.toolCallId);
    if (row) this.upsert(part.toolCallId, { ...row.data, ...(screened ? { screened } : {}), ...(outgoing ? { outgoing } : {}) });
  }

  /** Adds an approval request that didn't come from the stream (a flagged result). */
  addApproval(p: ApprovalPart): void {
    this.parts.push(p);
    this.emit(p);
  }

  private addPart(part: TextStreamPart<ToolSet>): void {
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
        // Source parts include every search result, cited or not (docs/specs/2026-12-24-sources-line-only-cited-links-and-a-tidy.md);
        // only Google's are kept, as the fallback for a step without grounding supports.
        if (this.provider === 'google' && part.sourceType === 'url') this.stepSources.push({ url: part.url, title: part.title });
        return;
      case 'finish-step':
        if (this.provider === 'google') this.groundedSources(part.providerMetadata);
        return;
      case 'tool-call': {
        if (isWorkspaceTool(part.toolName)) {
          this.computerRow(part.toolCallId, part.toolName, part.input, undefined, 'running');
          return;
        }
        if (isBrowserTool(part.toolName)) {
          this.browserRow(part.toolCallId, part.toolName, part.input, undefined, 'running');
          return;
        }
        const kind = classify(part.toolName);
        if (kind) this.upsert(part.toolCallId, { kind, ...fromInput(kind, part.input), state: 'running' });
        else this.connectorRow(part.toolCallId, part.toolName, part.input, undefined, 'running');
        return;
      }
      case 'tool-result': {
        if (isWorkspaceTool(part.toolName)) {
          const error = toolError(part.output);
          this.computerRow(part.toolCallId, part.toolName, part.input, part.output, error ? 'error' : 'done', error);
          return;
        }
        if (isBrowserTool(part.toolName)) {
          const error = toolError(part.output);
          this.browserRow(part.toolCallId, part.toolName, part.input, part.output, error ? 'error' : 'done', error);
          return;
        }
        const kind = classify(part.toolName);
        if (!kind) {
          const error = toolError(part.output);
          this.connectorRow(part.toolCallId, part.toolName, part.input, part.output, error ? 'error' : 'done', error);
          return;
        }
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
      case 'tool-approval-request': {
        // Automatic decisions (e.g. a gated call in the memory flush, denied) aren't shown,
        // except a connector's refusal (docs/specs/2026-12-23-connectors.md).
        const refused = part.isAutomatic ? this.notes?.refusal(part.toolCall.toolCallId) : undefined;
        if (part.isAutomatic && refused === undefined) return;
        const card = this.notes?.card(part.toolCall.toolCallId);
        const p: ApprovalPart = {
          type: 'data-approval',
          id: part.approvalId,
          data: {
            approvalId: part.approvalId,
            toolName: part.toolCall.toolName,
            input: part.toolCall.input,
            summary: card?.summary ?? summarize(part.toolCall.toolName, part.toolCall.input),
            details: card?.details ?? null,
            status: refused !== undefined ? 'refused' : 'pending',
            ...(refused !== undefined ? { reason: refused } : {}),
          },
        };
        this.parts.push(p);
        this.emit(p);
        return;
      }
      case 'tool-output-denied': {
        const prev = this.activities.get(part.toolCallId);
        if (prev) this.upsert(part.toolCallId, { ...prev.data, state: 'error', error: this.notes?.refusal(part.toolCallId) !== undefined ? 'Refused' : 'Not approved' });
        return;
      }
      case 'tool-error': {
        if (isWorkspaceTool(part.toolName)) {
          this.computerRow(part.toolCallId, part.toolName, part.input, undefined, 'error', errorText(part.error));
          return;
        }
        if (isBrowserTool(part.toolName)) {
          this.browserRow(part.toolCallId, part.toolName, part.input, undefined, 'error', errorText(part.error));
          return;
        }
        const kind = classify(part.toolName);
        if (!kind) {
          this.connectorRow(part.toolCallId, part.toolName, part.input, undefined, 'error', errorText(part.error));
          return;
        }
        const prev = this.activities.get(part.toolCallId)?.data;
        this.upsert(part.toolCallId, { ...(prev ?? fromInput(kind, part.input)), kind, state: 'error', error: errorText(part.error) });
        return;
      }
      default:
        return;
    }
  }

  /**
   * Google: the chunks the step's grounding supports point at, read from `groundingChunks` itself,
   * never by position in the source parts (those skip non-web chunks and URLs already emitted).
   * Without metadata or a `groundingSupports` key, the step's source parts all count.
   */
  private groundedSources(providerMetadata: unknown): void {
    const buffered = this.stepSources;
    this.stepSources = [];
    const google = asObject(asObject(providerMetadata).google);
    // A long answer continued over several requests reports each request's metadata as well.
    const metas = (Array.isArray(google.groundingMetadataPerRequest) ? google.groundingMetadataPerRequest : [google.groundingMetadata]).map(asObject);
    const grounded = metas.filter((m) => m.groundingSupports != null);
    if (grounded.length === 0) {
      this.citedSources.push(...buffered);
      return;
    }
    for (const m of grounded) {
      const chunks = Array.isArray(m.groundingChunks) ? m.groundingChunks : [];
      // In the order the text first relies on them, like citations.
      const indices = new Set<number>();
      for (const support of Array.isArray(m.groundingSupports) ? m.groundingSupports : []) {
        const idx = asObject(support).groundingChunkIndices;
        if (Array.isArray(idx)) for (const i of idx) if (Number.isInteger(i)) indices.add(i);
      }
      for (const i of indices) {
        const web = asObject(asObject(chunks[i]).web);
        if (typeof web.uri !== 'string' || !web.uri) continue;
        this.citedSources.push(typeof web.title === 'string' && web.title ? { url: web.uri, title: web.title } : { url: web.uri });
      }
    }
  }

  /** A connector call's row, when its connector describes it. */
  private connectorRow(id: string, toolName: string, input: unknown, output: unknown, state: Activity['state'], error?: string): void {
    const a = connectorOfTool(toolName)?.activity?.(toolName, asObject(input), output);
    if (!a) return;
    const prev = this.activities.get(id)?.data;
    this.upsert(id, { kind: 'connector', label: a.label, detail: a.detail ?? prev?.detail, state, error });
  }

  /** A workspace call's row: "Ran: <command> — exit N", "Wrote: <path>", … */
  private computerRow(id: string, toolName: string, input: unknown, output: unknown, state: Activity['state'], error?: string): void {
    const a = workspaceActivity(toolName, asObject(input), output);
    if (!a) return;
    this.upsert(id, { kind: 'computer', label: a.label, detail: a.detail, exitCode: a.exitCode, fileId: a.fileId, caption: a.caption, state, error });
  }

  /** A browser call's row: "Opened example.com", "Clicked Submit", … */
  private browserRow(id: string, toolName: string, input: unknown, output: unknown, state: Activity['state'], error?: string): void {
    const a = browserActivity(toolName, asObject(input), output);
    if (!a) return;
    const prev = this.activities.get(id)?.data;
    // A failed call has no output: keep the detail the running row had.
    this.upsert(id, {
      kind: 'browser',
      label: a.label,
      detail: output === undefined ? (prev?.detail ?? a.detail) : (a.detail ?? prev?.detail),
      ...(a.openBrowser ? { openBrowser: true } : {}),
      state,
      error,
    });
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

  /**
   * Links the answer used, on every provider: the ones its text cites (Google: its grounding
   * supports), plus pages read. Uncited search results don't count.
   */
  get sources(): Source[] {
    const seen = new Set<string>();
    const out: Source[] = [];
    for (const s of [...this.earlierSources, ...this.citedSources, ...this.readSources]) {
      if (seen.has(s.url)) continue;
      seen.add(s.url);
      out.push(s.title ? { url: s.url, title: s.title } : { url: s.url });
    }
    return out;
  }

  /** The approval parts of the answer (they are updated in place as their status changes). */
  get approvalParts(): ApprovalPart[] {
    return this.parts.filter((p): p is ApprovalPart => p.type === 'data-approval');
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
