/**
 * The conversation as the model sees it: stamped user messages, answers with a line of the
 * links they used, task notifications labelled with their task, backend notices labelled as
 * such, and consecutive assistant messages merged so every provider gets alternating turns
 * (docs/specs/2026-12-22-web-access.md, docs/specs/2026-12-22-scheduled-tasks.md).
 */
import type { ModelMessage } from 'ai';
import type { Message } from './db/schema.js';
import { sentStamp } from './time.js';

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
export function toModelMessages(history: HistoryMessage[], taskTitles: ReadonlyMap<string, string> = new Map()): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (const m of history) {
    if (m.role !== 'user' && m.content.length === 0) continue;
    const next = toModelMessage(m, taskTitles);
    const prev = out.at(-1);
    if (prev && prev.role === 'assistant' && next.role === 'assistant') {
      prev.content = `${prev.content as string}\n\n${next.content as string}`;
    } else {
      out.push(next);
    }
  }
  if (out[0]?.role === 'assistant') out.unshift({ role: 'user', content: '[Conversation start]' });
  return out;
}
