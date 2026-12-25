import { useCallback, useEffect, useRef, useState } from 'react';
import { api, modelName, type ProviderOption, type UsageCell, type UsageRange, type UsageResponse } from './api';
import { minutes, money, tokens } from './format';
import { Monogram } from './Monogram';
import { useRefresh } from './refresh';

const RANGES: { id: UsageRange; label: string }[] = [
  { id: 'today', label: 'Today' },
  { id: '7d', label: 'Last 7 days' },
  { id: '30d', label: 'Last 30 days' },
];

/** A cost: "unpriced" when nothing was priced, the amount plus "+ unpriced" when only some was. */
function CostText({ cell }: { cell: Pick<UsageCell, 'cost' | 'unpriced'> }) {
  if (cell.unpriced && cell.cost === 0) return <em className="unpriced">unpriced</em>;
  return (
    <>
      {money(cell.cost)}
      {cell.unpriced && <small className="plus-unpriced">+ unpriced</small>}
    </>
  );
}

/** Tokens and cost per agent, chat and task, over a range. */
export function Usage({ providers }: { providers: ProviderOption[] }) {
  const [range, setRange] = useState<UsageRange>('7d');
  const [data, setData] = useState<UsageResponse>();
  const [error, setError] = useState<string>();
  const request = useRef(0);

  const reload = useCallback(async () => {
    const seq = ++request.current;
    try {
      const res = await api.usage(range);
      if (seq !== request.current) return;
      setData(res);
      setError(undefined);
    } catch (err) {
      if (seq === request.current) setError((err as Error).message);
    }
  }, [range]);

  useEffect(() => {
    void reload();
  }, [reload]);
  useRefresh(reload);

  // Don't show another range's numbers under the new range's button.
  const shown = data?.range === range ? data : undefined;

  return (
    <div className="tasks">
      <div className="range" role="tablist" aria-label="Period">
        {RANGES.map((r) => (
          <button key={r.id} role="tab" aria-selected={range === r.id} onClick={() => setRange(r.id)}>
            {r.label}
          </button>
        ))}
      </div>
      {error && <p className="error">{error}</p>}
      {!shown ? (
        !error && <div className="center">Loading…</div>
      ) : (
        <>
          <section className="task usage-total">
            <div>
              <span className="label">All agents</span>
              <span className="big">
                {shown.total.unpriced && shown.total.cost === 0 ? (
                  <em className="unpriced">unpriced</em>
                ) : (
                  money(shown.total.cost)
                )}
              </span>
            </div>
            {shown.total.unpriced && <span className="badge">+ unpriced usage</span>}
            <span className="tokens">
              {shown.total.inputTokens.toLocaleString()} in · {shown.total.outputTokens.toLocaleString()} out
            </span>
          </section>
          {shown.agents.length === 0 && <p className="empty">No usage in this period.</p>}
          {shown.agents.map((a) => (
            <article key={a.id} className="task">
              <div className="usage-head">
                <Monogram agent={a} size="sm" />
                <h3>
                  <a href={`#/a/${a.id}`}>{a.name}</a>
                  <small>{modelName(providers, a.provider, a.model)}</small>
                </h3>
                <strong>
                  <CostText cell={a.total} />
                </strong>
              </div>
              <table className="usage-table">
                <thead>
                  <tr>
                    <th />
                    <th className="tokens-col">In</th>
                    <th className="tokens-col">Out</th>
                    <th>Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {a.rows.map((r) => {
                    const ended = r.kind === 'task' && r.status !== 'active' && r.status !== 'paused';
                    return (
                      <tr key={r.kind === 'task' ? r.taskId : r.kind} className={r.kind === 'screening' ? 'screening-row' : undefined}>
                        <td>
                          {r.kind === 'chat' ? 'Chat' : r.kind === 'screening' ? 'Screening' : r.kind === 'voice' ? 'Voice' : r.title}
                          {ended && r.kind === 'task' && <span className="ended"> · {r.status}</span>}
                          <span className="sub">
                            {r.kind === 'voice' ? minutes(r.seconds) : `${tokens(r.inputTokens)} in · ${tokens(r.outputTokens)} out`}
                          </span>
                        </td>
                        {r.kind === 'voice' ? (
                          <td className="tokens-col" colSpan={2}>
                            {minutes(r.seconds)}
                          </td>
                        ) : (
                          <>
                            <td className="tokens-col">{tokens(r.inputTokens)}</td>
                            <td className="tokens-col">{tokens(r.outputTokens)}</td>
                          </>
                        )}
                        <td>
                          <CostText cell={r} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </article>
          ))}
          <p className="usage-note">
            Chat includes answers, the memory flush and summaries. Screening is the cost of the screener model. Voice is speech-to-text, priced per minute. Costs come from the prices in config/models.json; provider
            search fees aren't included.
          </p>
        </>
      )}
    </div>
  );
}
