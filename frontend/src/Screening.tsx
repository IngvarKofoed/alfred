import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  modelName,
  type Agent,
  type ProviderOption,
  type ScreeningFilter,
  type ScreeningJson,
  type ScreeningRange,
  type ScreeningRow,
  type ScreeningsResponse,
} from './api';
import { useBrowserState } from './browserState';
import { dateTime, money, tokens } from './format';
import { useRefresh } from './refresh';
import {
  defaultLabel,
  defaultSecond,
  highestLevel,
  quoteSegments,
  reportedChunk,
  verdictLines,
  type VerdictLine,
} from './screeningView';

const RANGES: { id: ScreeningRange; label: string }[] = [
  { id: 'today', label: 'Today' },
  { id: '7d', label: '7 days' },
  { id: '30d', label: '30 days' },
];

const FILTERS: { id: ScreeningFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'in', label: 'In' },
  { id: 'out', label: 'Out' },
  { id: 'flagged', label: 'Flagged' },
  { id: 'overruled', label: 'Overruled' },
];

/** A piece of the screened text: one part (or the share of it that the part before didn't cover). */
export type TextPiece = { part: number; text: string; flagged: boolean };

/** Splits the text by the screener's parts. Consecutive parts overlap, so each piece starts where the one before ended; the flagged part keeps its whole range. */
export function textPieces(s: Pick<ScreeningJson, 'text' | 'ranges' | 'flaggedChunk'>): TextPiece[] {
  if (s.text === null) return [];
  const { text } = s;
  if (s.ranges.length === 0) return [{ part: 1, text, flagged: false }];
  // Piece i covers [cut[i], cut[i+1]). Each part starts where the one before ended, except the
  // flagged part, which keeps its whole range (the overlap included), so nothing it flagged is folded away.
  const f = s.flaggedChunk;
  const n = s.ranges.length;
  const cut = s.ranges.map(([start], i) => (i === 0 ? 0 : f === i + 1 ? start : Math.max(start, s.ranges[i - 1]![1])));
  if (f && f < n) cut[f] = s.ranges[f - 1]![1];
  cut.push(text.length);
  const pieces: TextPiece[] = [];
  for (let i = 0; i < n; i++) {
    if (cut[i + 1]! > cut[i]!) pieces.push({ part: i + 1, text: text.slice(cut[i], cut[i + 1]), flagged: f === i + 1 });
  }
  return pieces;
}

/** The screened text with the flagged part highlighted: the quote alone when it was found in it. Other parts show in full, or folded when `fold` is set. */
export function ScreenedText({ screening, fold }: { screening: ScreeningJson; fold?: boolean }) {
  const reported = reportedChunk(screening);
  const pieces = textPieces({ ...screening, flaggedChunk: reported });
  const highlighted = pieces.some((p) => p.flagged);
  const text = screening.text ?? '';
  return (
    <>
      <pre tabIndex={0}>
        {pieces.map((p) => {
          if (p.flagged) {
            const start = screening.ranges[p.part - 1]?.[0] ?? 0;
            const { segments } = quoteSegments(text, start, start + p.text.length, screening);
            const whole = segments.length === 1 && segments[0]!.mark;
            return (
              <Fragment key={p.part}>
                {segments.map((seg, i) =>
                  seg.mark ? (
                    <mark key={i} className={whole ? undefined : 'quote'}>
                      {seg.text}
                    </mark>
                  ) : (
                    <Fragment key={i}>{seg.text}</Fragment>
                  ),
                )}
              </Fragment>
            );
          }
          if (fold && highlighted) {
            return (
              <details className="folded-part" key={p.part}>
                <summary>
                  […part {p.part} of {screening.chunks} passed…]
                </summary>
                {p.text}
              </details>
            );
          }
          return <Fragment key={p.part}>{p.text}</Fragment>;
        })}
      </pre>
      {(() => {
        const p = pieces.find((x) => x.flagged);
        if (!p) return null;
        const start = screening.ranges[p.part - 1]?.[0] ?? 0;
        const { note } = quoteSegments(text, start, start + p.text.length, screening);
        return note && <p className="quote-note">{note}</p>;
      })()}
    </>
  );
}

const LINE_VERB: Record<VerdictLine['status'], string> = { flag: 'flag', pass: 'pass', failed: 'failed' };

/** "Screener (<model>): flag — <reason>" and "Second opinion (<model>, <level>): pass — <reason>", each with its quote. */
export function VerdictLines({ screening, providers = [] }: { screening: ScreeningJson | ScreeningRow; providers?: ProviderOption[] }) {
  const lines = verdictLines(screening);
  if (!lines) return null;
  const { first, second } = lines;
  const text = (l: VerdictLine) => `${LINE_VERB[l.status]} — ${l.reason || (l.status === 'failed' ? 'no verdict' : 'no reason given')}`;
  const quote = (l: VerdictLine) => l.quote && <blockquote className="verdict-quote">{l.quote}</blockquote>;
  return (
    <div className="verdict-lines">
      {lines.bothFailed && <p className="both-failed">Both checks failed</p>}
      <div className={`vline ${first.status}`}>
        <strong>Screener ({modelName(providers, first.provider, first.model)}):</strong> {text(first)}
        {quote(first)}
      </div>
      {second && (
        <div className={`vline ${second.status}`}>
          <strong>
            Second opinion (
            {second.model ? `${modelName(providers, second.provider, second.model)}, ${second.level}` : 'model unknown'}):
          </strong>{' '}
          {text(second)}
          {quote(second)}
        </div>
      )}
    </div>
  );
}

/** Loads one screening's detail. */
export function useScreeningDetail(agentId: string | undefined, id: string | undefined) {
  const [detail, setDetail] = useState<ScreeningJson>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!agentId || !id) return;
    let live = true;
    api.screening(agentId, id).then(
      (d) => live && setDetail(d),
      (err: Error) => live && setError(err.message),
    );
    return () => {
      live = false;
    };
  }, [agentId, id]);
  return { detail, error };
}

const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
}

function Decision({ row, agentId }: { row: ScreeningRow; agentId: string }) {
  const d = row.decision;
  if (row.verdict !== 'flag' || !d) return null;
  switch (d.status) {
    case 'pending':
      return (
        <span className="decision waiting">
          Waiting for you ·{' '}
          {row.kind === 'chat' ? <a href={`#/a/${agentId}`}>open in chat</a> : <a href="#/approvals">open in Approvals</a>}
        </span>
      );
    case 'approved':
    case 'done':
      return <span className="decision approved">Approved by you{d.decidedAt ? ` at ${time(d.decidedAt)}` : ''}</span>;
    case 'rejected':
      return <span className="decision rejected">Rejected by you{d.reason ? `: '${d.reason}'` : ''}</span>;
    case 'expired':
      return <span className="decision rejected">Expired</span>;
    case 'cancelled':
      return <span className="decision rejected">Cancelled</span>;
    default:
      return <span className="decision rejected">{d.status}</span>;
  }
}

/** The verdict log of one agent's screener. Mount with key={agentId}. */
export function Screening({ agent, providers }: { agent: Agent; providers: ProviderOption[] }) {
  const [range, setRange] = useState<ScreeningRange>('7d');
  const [filter, setFilter] = useState<ScreeningFilter>('all');
  const [data, setData] = useState<ScreeningsResponse>();
  const [error, setError] = useState<string>();
  const request = useRef(0);

  const reload = useCallback(async () => {
    const seq = ++request.current;
    try {
      const res = await api.screenings(agent.id, range, filter);
      if (seq !== request.current) return;
      setData(res);
      setError(undefined);
    } catch (err) {
      if (seq === request.current) setError((err as Error).message);
    }
  }, [agent.id, range, filter]);

  useEffect(() => {
    void reload();
  }, [reload]);
  useRefresh(reload);

  const shown = data?.range === range && data.filter === filter ? data : undefined;
  const groups: { day: string; rows: ScreeningRow[] }[] = [];
  for (const row of shown?.rows ?? []) {
    const day = dayLabel(row.createdAt);
    const last = groups[groups.length - 1];
    if (last?.day === day) last.rows.push(row);
    else groups.push({ day, rows: [row] });
  }

  return (
    <div className="tasks screening-view">
      {error && <p className="error">{error}</p>}
      <div className="screen-bar">
        <div className="range" role="tablist" aria-label="Period">
          {RANGES.map((r) => (
            <button key={r.id} role="tab" aria-selected={range === r.id} onClick={() => setRange(r.id)}>
              {r.label}
            </button>
          ))}
        </div>
        <div className="range" role="tablist" aria-label="Show">
          {FILTERS.map((f) => (
            <button key={f.id} role="tab" aria-selected={filter === f.id} onClick={() => setFilter(f.id)}>
              {f.label}
            </button>
          ))}
        </div>
      </div>
      {!shown ? (
        !error && <div className="center">Loading…</div>
      ) : (
        <>
          <section className="screen-summary" aria-label="Totals">
            <div>
              <span className="label">Texts screened</span>
              <span className="big">{shown.totals.count}</span>
            </div>
            <div>
              <span className="label">Flagged</span>
              <span className={shown.totals.flagged ? 'big flagged-n' : 'big'}>{shown.totals.flagged}</span>
            </div>
            {shown.totals.overruled > 0 && (
              <div>
                <span className="label">Overruled</span>
                <span className="big">{shown.totals.overruled}</span>
              </div>
            )}
            <div>
              <span className="label">Cost</span>
              <span className="big">{money(shown.totals.cost)}</span>
            </div>
          </section>
          {shown.rows.length === 0 && (
            <p className="empty">
              {filter === 'flagged'
                ? 'Nothing was flagged in this period.'
                : filter === 'overruled'
                  ? 'No flag was overruled in this period.'
                  : 'No texts were screened in this period.'}
            </p>
          )}
          {groups.length > 0 && (
            <div className="verdicts">
              {groups.map((g) => (
                <Fragment key={g.day}>
                  <div className="day">{g.day}</div>
                  {g.rows.map((row) => (
                    <VerdictRow key={row.id} row={row} agentId={agent.id} providers={providers} />
                  ))}
                </Fragment>
              ))}
            </div>
          )}
          {shown.rows.length >= 500 && <p className="usage-note">Showing the newest 500.</p>}
          <p className="usage-note">
            Provider web search isn't screened, and its content brings back the lockdowns in that answer.
          </p>
        </>
      )}
    </div>
  );
}

function VerdictRow({ row, agentId, providers }: { row: ScreeningRow; agentId: string; providers: ProviderOption[] }) {
  const [open, setOpen] = useState(false);
  const flag = row.verdict === 'flag';
  const overruled = verdictLines(row)?.overruled ?? false;
  return (
    <details className="verdict" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <time dateTime={row.createdAt}>{time(row.createdAt)}</time>
        <span className={flag ? 'badge badge-flag' : 'badge badge-pass'}>{flag ? 'Flag' : 'Pass'}</span>
        <span className="what">
          <span className="src">
            <code>{row.toolName}</code>
            {row.direction === 'out' && <span className="badge">Outgoing</span>}
            <span className="where">{row.kind === 'chat' ? 'Chat' : (row.taskTitle ?? 'Task')}</span>
          </span>
          <span className="target">{row.source}</span>
          {overruled ? (
            <span className="why">Second opinion overruled a flag</span>
          ) : (
            row.reason && <span className="why">{row.reason}</span>
          )}
          <Decision row={row} agentId={agentId} />
        </span>
        <span className="cost">{row.cost === null ? '' : money(row.cost)}</span>
      </summary>
      {open && <VerdictBody row={row} agentId={agentId} providers={providers} />}
    </details>
  );
}

function VerdictBody({ row, agentId, providers }: { row: ScreeningRow; agentId: string; providers: ProviderOption[] }) {
  const { detail, error } = useScreeningDetail(agentId, row.hasText ? row.id : undefined);
  return (
    <div className="verdict-body">
      {row.second ? (
        <VerdictLines screening={row} providers={providers} />
      ) : null}
      <dl>
        {!row.second && (
          <>
            <dt>Screener</dt>
            <dd>{modelName(providers, row.provider, row.model)}</dd>
          </>
        )}
        <dt>Parts</dt>
        <dd>
          {row.chunks === 1 ? '1 part' : `${row.chunks} parts`}
          {row.flaggedChunk !== null && ` · flagged in part ${row.flaggedChunk}`}
          {row.chunkVerdicts.length > 1 && (
            <ul className="parts">
              {row.chunkVerdicts.map((c, i) => (
                <li key={i}>
                  Part {i + 1}: {c.verdict === 'flag' ? 'flagged' : 'passed'}
                  {c.failed ? ' (the screener failed)' : ''}
                  {c.verdict === 'flag' && c.reason ? ` · ${c.reason}` : ''}
                </li>
              ))}
            </ul>
          )}
        </dd>
        {row.durationMs !== null && (
          <>
            <dt>Duration</dt>
            <dd>{(row.durationMs / 1000).toFixed(1)} s</dd>
          </>
        )}
        {row.inputTokens !== null && row.outputTokens !== null && (
          <>
            <dt>Tokens</dt>
            <dd>
              {tokens(row.inputTokens)} in · {tokens(row.outputTokens)} out
            </dd>
          </>
        )}
        <dt>Screened</dt>
        <dd>{dateTime(row.createdAt)}</dd>
      </dl>
      {!row.hasText ? (
        <p className="empty">The text was cleared after 30 days.</p>
      ) : error ? (
        <p className="error">{error}</p>
      ) : !detail ? (
        <p className="empty">Loading…</p>
      ) : detail.text === null ? (
        <p className="empty">The text was cleared after 30 days.</p>
      ) : (
        <ScreenedText screening={detail} />
      )}
    </div>
  );
}

/** Screening in the agent's settings. It saves by itself, like the Computer section. */
export function ScreeningSettings({
  agent,
  providers,
  onSaved,
}: {
  agent: Agent;
  providers: ProviderOption[];
  onSaved: (agent: Agent) => void;
}) {
  // Only models with a price can screen: the cost has to be counted.
  const priced = providers
    .map((p) => ({ ...p, models: p.models.filter((m) => m.price) }))
    .filter((p) => p.models.length > 0);
  const { state: browser } = useBrowserState(agent.id);
  const browserOff = browser !== undefined && !browser.enabled;
  const [on, setOn] = useState(agent.screening);
  const [outgoing, setOutgoing] = useState(agent.screenOutgoing);
  const [provider, setProvider] = useState(agent.screenerProvider ?? priced[0]?.id ?? '');
  const [model, setModel] = useState(
    agent.screenerModel ?? priced.find((p) => p.id === (agent.screenerProvider ?? priced[0]?.id))?.models[0]?.id ?? '',
  );
  const [secondKey, setSecondKey] = useState(
    agent.secondProvider && agent.secondModel ? `${agent.secondProvider}:${agent.secondModel}` : '',
  );
  const [secondLevel, setSecondLevel] = useState(agent.secondLevel ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [stats, setStats] = useState<{ week: number; onSince: string | null }>();

  const loadStats = useCallback(() => {
    api.screenings(agent.id, '7d', 'all').then(
      (r) => setStats({ week: r.week, onSince: r.onSince }),
      () => undefined,
    );
  }, [agent.id]);
  useEffect(loadStats, [loadStats]);

  const current = priced.find((p) => p.id === provider);
  const pickProvider = (id: string) => {
    setProvider(id);
    setModel(priced.find((p) => p.id === id)?.models[0]?.id ?? '');
  };

  const fallback = defaultSecond(priced, { provider, model });
  const secondChoice = secondKey
    ? priced
        .flatMap((p) => p.models.map((m) => ({ provider: p.id, model: m })))
        .find((x) => `${x.provider}:${x.model.id}` === secondKey)
    : undefined;
  const pickSecond = (key: string) => {
    setSecondKey(key);
    const m = priced
      .flatMap((p) => p.models.map((x) => ({ key: `${p.id}:${x.id}`, x })))
      .find((x) => x.key === key)?.x;
    setSecondLevel(m ? (highestLevel(m.levels) ?? m.levels[0] ?? 'default') : '');
  };
  const secondDirty = secondKey !== (agent.secondProvider && agent.secondModel ? `${agent.secondProvider}:${agent.secondModel}` : '') || secondLevel !== (agent.secondLevel ?? '');

  const dirty = (on && secondDirty) ||
    on !== agent.screening || (on && outgoing !== agent.screenOutgoing) || (on && (provider !== agent.screenerProvider || model !== agent.screenerModel));

  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const saved = await api.updateAgent(agent.id, {
        screening: on,
        screenOutgoing: on && outgoing,
        screenerProvider: provider || null,
        screenerModel: model || null,
        secondProvider: secondChoice?.provider ?? null,
        secondModel: secondChoice?.model.id ?? null,
        secondLevel: secondChoice ? secondLevel || null : null,
      });
      setOn(saved.screening);
      setOutgoing(saved.screenOutgoing);
      onSaved(saved);
      loadStats();
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy(false);
  };

  return (
    <section className="screening-settings" aria-labelledby="screening-heading">
      <h2 id="screening-heading">
        Screening
      </h2>
      <small className="muted">
        A second model reads untrusted tool results (web pages, email, files, command output) before the agent does.
      </small>
      <label className="checkbox">
        <input
          type="checkbox"
          role="switch"
          checked={on}
          disabled={busy || (browserOff && !agent.screening)}
          onChange={(e) => setOn(e.target.checked)}
        />
        <span>
          Screen untrusted text
          {browserOff && !agent.screening && <small>Turn the browser on first</small>}
          {agent.screening && stats?.onSince && (
            <small>
              On since {dateTime(stats.onSince)} · {stats.week} {stats.week === 1 ? 'text' : 'texts'} screened this week
            </small>
          )}
        </span>
      </label>
      <label className="checkbox">
        <input
          type="checkbox"
          role="switch"
          checked={on && outgoing}
          disabled={busy || !on}
          onChange={(e) => setOutgoing(e.target.checked)}
        />
        <span>
          Screen outgoing
          <small>
            After private data, URLs, typed text and commands are checked for private data before they leave; a flag
            asks you.
          </small>
        </span>
      </label>
      <div className="picker" aria-disabled={!on}>
        <label>
          <span>Screener provider</span>
          <select value={provider} onChange={(e) => pickProvider(e.target.value)} disabled={!on || busy}>
            {!current && <option value={provider}>{provider || 'Choose…'}</option>}
            {priced.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Screener model</span>
          <select value={model} onChange={(e) => setModel(e.target.value)} disabled={!on || busy || !current}>
            {current && !current.models.some((m) => m.id === model) && <option value={model}>{model || 'Choose…'}</option>}
            {current?.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {on && (
        <div className="picker second-opinion">
          <label>
            <span>Second opinion model</span>
            <select value={secondKey} onChange={(e) => pickSecond(e.target.value)} disabled={busy}>
              <option value="">{defaultLabel(priced, fallback)}</option>
              {priced.map((p) => (
                <optgroup key={p.id} label={p.name}>
                  {p.models.map((m) => (
                    <option key={m.id} value={`${p.id}:${m.id}`}>
                      {m.name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
          <label>
            <span>Second opinion level</span>
            <select value={secondChoice ? secondLevel : ''} onChange={(e) => setSecondLevel(e.target.value)} disabled={busy || !secondChoice}>
              {!secondChoice && <option value="">{fallback.level}</option>}
              {secondChoice?.model.levels.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {on && <small className="muted">Every flag is checked again by the second opinion; it reaches you only when that agrees or fails too.</small>}
      <small className="muted">Only models with a price in config/models.json are offered. The screener runs at the model's default level.</small>
      <ul className="screening-how">
        <li>
          <strong>Pass:</strong> the text reaches the agent, with no lockdowns.
        </li>
        <li>
          <strong>Flag:</strong> the answer pauses for your approval.
        </li>
        <li>
          <strong>Failure:</strong> if the screener can't give a verdict, that counts as a flag.
        </li>
      </ul>
      <p className="screening-warning">
        <strong>Weaker protection.</strong> This is the agent's default: passed text doesn't lock memory, tasks, web,
        browser or commands. The locks recorded while screening is on (private tasks, a locked workspace) take effect
        again when screening is turned off.
      </p>
      {error && <p className="error">{error}</p>}
      <div className="actions">
        <button type="button" className="primary" disabled={busy || !dirty || (on && !model)} onClick={() => void save()}>
          Save screening
        </button>
        <a href={`#/a/${agent.id}/screening`}>See verdicts</a>
      </div>
    </section>
  );
}
