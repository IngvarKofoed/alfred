/**
 * The conversation as the model sees it: stamped user messages, answers with a line of the
 * links they used, task notifications labelled with their task, backend notices labelled as
 * such, and consecutive assistant messages merged so every provider gets alternating turns
 * (docs/specs/2026-12-22-web-access.md, docs/specs/2026-12-22-scheduled-tasks.md). After a
 * compaction, the summary replaces the messages it covers
 * (docs/specs/2026-12-22-memory-and-compaction.md).
 */
import type { ModelMessage } from 'ai';
import type { Message } from './db/schema.js';
import { localTime, sentStamp } from './time.js';

/**
 * How a source appears in the history line. Google grounding sources are long, expiring
 * redirect links (vertexaisearch.cloud.google.com/grounding-api-redirect/…) that mean nothing
 * to a model, so they appear as their title, which Google sets to the site's domain.
 */
function sourceLabel(s: { url: string; title?: string }): string {
  const isGoogleRedirect = s.url.startsWith('https://vertexaisearch.cloud.google.com/grounding-api-redirect/');
  return isGoogleRedirect ? (s.title ?? 'a Google search result') : s.url;
}

/** A backend notice: an assistant-role message no model produced. */
export function isNotice(m: Pick<Message, 'role' | 'provider'>): boolean {
  return m.role === 'assistant' && !m.provider;
}

type HistoryMessage = Pick<Message, 'role' | 'content' | 'createdAt' | 'sources' | 'provider' | 'taskId'>;

/** One stored message as model text. `taskTitles` names the tasks messages refer to. */
export function toModelMessage(m: HistoryMessage, taskTitles: ReadonlyMap<string, string> = new Map()): ModelMessage {
  if (m.role === 'user') return { role: 'user', content: `${sentStamp(m.createdAt)}\n${m.content}` };
  const used = [...new Set((m.sources ?? []).map(sourceLabel))];
  const sources = used.length ? `\n\n[Sources used: ${used.join(', ')}]` : '';
  const title = m.taskId ? taskTitles.get(m.taskId) : undefined;
  const task = m.taskId && title !== undefined ? `task "${title}" (${m.taskId})` : undefined;
  let label = '';
  if (isNotice(m)) label = task ? `[Alfred notice about ${task}]\n` : '[Alfred notice]\n';
  else if (task) label = `[From ${task}]\n`;
  return { role: 'assistant', content: label + m.content + sources };
}

/**
 * The model-facing history. Failed answers with no content are left out; consecutive
 * assistant messages (notifications, notices, or one landing between a question and its
 * answer) are merged into one turn; a history that would start with an assistant turn gets
 * a placeholder user turn first.
 */
export type SummaryTurn = { summary: string; throughCreatedAt: Date };

/** Whether a stored message is part of what the model sees (failed answers with no content aren't). */
export function isModelFacing(m: Pick<Message, 'role' | 'content'>): boolean {
  return m.role === 'user' || m.content.length > 0;
}

/** The summary's header line, dated by the first message after it (or its cutoff). */
export function summaryText(s: SummaryTurn, firstKept?: Date): string {
  return `[Summary of the conversation before ${localTime(firstKept ?? s.throughCreatedAt)}]\n${s.summary}`;
}

export function toModelMessages(
  history: HistoryMessage[],
  taskTitles: ReadonlyMap<string, string> = new Map(),
  summary?: SummaryTurn,
): ModelMessage[] {
  const out: ModelMessage[] = [];
  const kept = summary ? history.filter((m) => m.createdAt.getTime() > summary.throughCreatedAt.getTime()) : history;
  for (const m of kept) {
    if (!isModelFacing(m)) continue;
    const next = toModelMessage(m, taskTitles);
    const prev = out.at(-1);
    if (prev && prev.role === 'assistant' && next.role === 'assistant') {
      prev.content = `${prev.content as string}\n\n${next.content as string}`;
    } else {
      out.push(next);
    }
  }
  if (summary) {
    const text = summaryText(summary, kept.find(isModelFacing)?.createdAt);
    // Merged into the first kept user turn, so turns still alternate.
    if (out[0]?.role === 'user') out[0] = { role: 'user', content: `${text}\n\n${out[0].content as string}` };
    else out.unshift({ role: 'user', content: text });
  } else if (out[0]?.role === 'assistant') {
    out.unshift({ role: 'user', content: '[Conversation start]' });
  }
  return out;
}
