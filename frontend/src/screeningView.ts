// Pure helpers for the Screening view and the approval card: the quote span inside a flagged
// chunk, the two verdict lines and the default second opinion. No React.
import type { ChunkVerdict, ProviderOption, ScreeningQuote } from './api';

export const NOT_FOUND_NOTE = "The screener's quote wasn't found in the text.";

export type QuoteSegment = { text: string; mark: boolean };

/**
 * The flagged chunk `text[start, end)` as segments. A found quote inside the chunk is marked alone;
 * otherwise the whole chunk is marked, with a note when a quote was returned but isn't in the text.
 */
export function quoteSegments(
  text: string,
  start: number,
  end: number,
  q: Pick<ScreeningQuote, 'quote' | 'quoteFound' | 'quoteAt' | 'quoteLength'>,
): { segments: QuoteSegment[]; note: string | null } {
  const at = q.quoteAt;
  const len = q.quoteLength;
  if (q.quoteFound === true && at !== null && len !== null && len > 0 && at >= start && at + len <= end) {
    const segments = [
      { text: text.slice(start, at), mark: false },
      { text: text.slice(at, at + len), mark: true },
      { text: text.slice(at + len, end), mark: false },
    ].filter((s) => s.text !== '');
    return { segments, note: null };
  }
  const note = q.quoteFound === false && q.quote ? NOT_FOUND_NOTE : null;
  return { segments: [{ text: text.slice(start, end), mark: true }], note };
}

const ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** The highest reasoning level a model offers, ignoring default and none. */
export function highestLevel(levels: string[]): string | null {
  const real = levels.filter((l) => l !== 'default' && l !== 'none');
  if (real.length === 0) return null;
  return [...real].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)).pop()!;
}

export type SecondChoice = { provider: string; model: string; level: string };

/** The second opinion Alfred uses when none is chosen; mirrors the backend's defaultSecondOpinion(). */
export function defaultSecond(providers: ProviderOption[], screener: { provider: string; model: string }): SecondChoice {
  const all = providers.flatMap((p) => p.models.map((m) => ({ provider: p.id, m })));
  const own = all.find((x) => x.provider === screener.provider && x.m.id === screener.model);
  const ownLevel = highestLevel(own?.m.levels ?? []);
  if (own && ownLevel) return { provider: own.provider, model: own.m.id, level: ownLevel };
  const base = own?.m.price ?? { input: 0, output: 0 };
  let best: (typeof all)[number] | undefined;
  for (const x of all) {
    const p = x.m.price;
    if (!p) continue;
    if (!(p.input > base.input || (p.input === base.input && p.output > base.output))) continue;
    const b = best?.m.price;
    if (!b || p.input < b.input || (p.input === b.input && p.output < b.output)) best = x;
  }
  if (best) return { provider: best.provider, model: best.m.id, level: highestLevel(best.m.levels) ?? 'default' };
  return { provider: screener.provider, model: screener.model, level: 'default' };
}

/** "Default: <model display name> at <level>". */
export function defaultLabel(providers: ProviderOption[], d: SecondChoice): string {
  const name = providers.find((p) => p.id === d.provider)?.models.find((m) => m.id === d.model)?.name ?? d.model;
  return `Default: ${name} at ${d.level}`;
}

export type VerdictLine = { status: 'flag' | 'pass' | 'failed'; reason: string; quote: string | null };
export type VerdictLines = {
  first: VerdictLine & { provider: string; model: string };
  second: (VerdictLine & { provider?: string; model?: string; level?: string }) | null;
  /** The screener flagged, the second opinion passed. */
  overruled: boolean;
  bothFailed: boolean;
  /** The chunk (1-based) the quote points into; null when nothing was reported. */
  reportedChunk: number | null;
};

type Verdicted = ScreeningQuote & {
  provider: string;
  model: string;
  verdict: 'pass' | 'flag';
  reason: string;
  failed: boolean;
  flaggedChunk: number | null;
  chunkVerdicts: ChunkVerdict[];
};

/** The chunk the quote refers to: the flagged one, or for an overruled row the first the screener flagged. */
export function reportedChunk(s: Pick<Verdicted, 'flaggedChunk' | 'chunkVerdicts' | 'second'>): number | null {
  if (s.flaggedChunk) return s.flaggedChunk;
  const i = s.chunkVerdicts.findIndex((c) => c.second);
  if (i >= 0) return i + 1;
  if (s.second) {
    const j = s.chunkVerdicts.findIndex((c) => c.verdict === 'flag');
    return j >= 0 ? j + 1 : null;
  }
  return null;
}

/** The two verdict lines of a screening, or null when it has no second check. */
export function verdictLines(s: Verdicted): VerdictLines | null {
  const idx = reportedChunk(s);
  const c = idx ? s.chunkVerdicts[idx - 1] : undefined;
  const second = s.second ?? c?.second ?? null;
  if (!second) return null;
  const fStatus: VerdictLine['status'] = c ? (c.failed ? 'failed' : c.verdict) : s.failed ? 'failed' : 'flag';
  const first = {
    provider: s.provider,
    model: s.model,
    status: fStatus,
    reason: c ? c.reason : s.reason,
    quote: (c ? c.quote : s.quote) || null,
  };
  const sStatus: VerdictLine['status'] = second.failed ? 'failed' : second.verdict;
  const line: NonNullable<VerdictLines['second']> = { status: sStatus, reason: second.reason, quote: second.quote || null };
  if ('model' in second) {
    line.provider = second.provider;
    line.model = second.model;
    line.level = second.level;
  }
  return {
    first,
    second: line,
    overruled: s.verdict === 'pass' && second.verdict === 'pass' && !second.failed,
    bothFailed: fStatus === 'failed' && sStatus === 'failed',
    reportedChunk: idx,
  };
}
