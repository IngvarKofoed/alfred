import { useEffect, useState, type FormEvent } from 'react';
import {
  api,
  RISK_LEVELS,
  type Agent,
  type AgentInput,
  type ConnectorInfo,
  type ProviderOption,
  type RiskLevel,
  type Tool,
} from './api';
import { Browser } from './Browser';
import { Computer } from './Computer';
import { Connectors } from './connectors/Connectors';
import { ModelPicker } from './ModelPicker';
import { noTasksText } from './tasks';

const RISK_LABELS: Record<RiskLevel, string> = {
  read: 'Read',
  'write-local': 'Write locally',
  consequential: 'Ask me first',
};

const stricter = (a: RiskLevel, b: RiskLevel) => RISK_LEVELS.indexOf(a) > RISK_LEVELS.indexOf(b);

type Props = {
  agent?: Agent;
  providers: ProviderOption[];
  onSaved: (agent: Agent) => void;
  onDeleted: (id: string) => void;
  onCancel: () => void;
};

const searchNames: Record<string, string> = {
  anthropic: 'Anthropic web search',
  openai: 'OpenAI web search',
  google: 'Google Search',
};

export function AgentSettings({ agent, providers, onSaved, onDeleted, onCancel }: Props) {
  const firstProvider = providers[0];
  const [form, setForm] = useState<AgentInput>(
    (agent && { ...agent, dailyBudgetUsd: Number(agent.dailyBudgetUsd ?? 10) }) ?? {
      name: '',
      instructions: '',
      provider: firstProvider?.id ?? '',
      model: firstProvider?.models[0]?.id ?? '',
      level: 'default',
      webAccess: true,
      dailyBudgetUsd: 10,
    },
  );
  // Kept as text so the field can be emptied while typing.
  const [budget, setBudget] = useState(String(Number(agent?.dailyBudgetUsd ?? 10)));
  const tasks = providers.find((p) => p.id === form.provider)?.models.find((m) => m.id === form.model)?.tasks;
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [tools, setTools] = useState<Tool[]>();
  const [toolsError, setToolsError] = useState<string>();

  const [connectors, setConnectors] = useState<ConnectorInfo[]>();
  const [connectorsError, setConnectorsError] = useState<string>();

  // Permissions and connectors are set on an existing agent only.
  const editing = Boolean(agent);
  useEffect(() => {
    if (!editing) return;
    api.tools().then(setTools, (err: Error) => setToolsError(err.message));
    api.connectors().then(setConnectors, (err: Error) => setConnectorsError(err.message));
  }, [editing]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const input = { ...form, dailyBudgetUsd: Number(budget) };
      // Only what is stricter than the default is stored. Without the list, leave it as it was.
      if (tools) {
        input.toolRisk = Object.fromEntries(
          tools.flatMap((t) => {
            const level = form.toolRisk?.[t.name];
            return t.gateable && level && stricter(level, t.level) ? [[t.name, level]] : [];
          }),
        );
      }
      onSaved(agent ? await api.updateAgent(agent.id, input) : await api.createAgent(input));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!agent || !confirm(`Delete ${agent.name} and its whole conversation?`)) return;
    setBusy(true);
    try {
      await api.deleteAgent(agent.id);
      onDeleted(agent.id);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  const toolRow = (t: Tool) => (
    <div className="tool" key={t.name}>
      <div>
        <code>{t.name}</code>
        <small>{t.description}</small>
        <small>{t.gateable ? `Default: ${RISK_LABELS[t.level]}` : "Run by the provider — can't require approval"}</small>
      </div>
      {t.gateable && (
        <select
          aria-label={`Permission for ${t.name}`}
          value={form.toolRisk?.[t.name] && stricter(form.toolRisk[t.name], t.level) ? form.toolRisk[t.name] : t.level}
          onChange={(e) => setForm({ ...form, toolRisk: { ...form.toolRisk, [t.name]: e.target.value as RiskLevel } })}
        >
          {RISK_LEVELS.slice(RISK_LEVELS.indexOf(t.level)).map((level) => (
            <option key={level} value={level}>
              {RISK_LABELS[level]}
            </option>
          ))}
        </select>
      )}
    </div>
  );

  // The computer, browser and connectors save on their own and have their own controls, so they sit outside the agent's form.
  return (
    <div className="settings">
      <form className="settings-form" onSubmit={submit}>
        {agent && <h2>{`${agent.name} settings`}</h2>}

        {providers.length === 0 && (
          <p className="notice">No LLM provider is available. Set at least one API key in .env and restart the backend.</p>
        )}

        <label className="field">
          <span>Name</span>
          <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required maxLength={100} />
        </label>

        <label className="field">
          <span>Instructions</span>
          <textarea
            value={form.instructions}
            onChange={(e) => setForm({ ...form, instructions: e.target.value })}
            rows={10}
            placeholder="Personality and standing instructions. Sent as the system prompt."
          />
        </label>

        <ModelPicker providers={providers} value={form} onChange={(sel) => setForm({ ...form, ...sel })} />

        {tasks && !tasks.ok && <p className="notice">{noTasksText(tasks.reason)}</p>}

        <label className="checkbox">
          <input
            type="checkbox"
            checked={form.webAccess}
            onChange={(e) => setForm({ ...form, webAccess: e.target.checked })}
          />
          <span>
            Web access
            <small>{searchNames[form.provider] ?? 'Web search'} and page reading</small>
          </span>
        </label>

        <label className="field">
          <span>Daily budget (USD)</span>
          <input
            type="number"
            inputMode="decimal"
            min={0}
            max={1000}
            step="any"
            required
            value={budget}
            onChange={(e) => setBudget(e.target.value)}
          />
          <small>Limits what task runs may spend per day. Chat doesn't count.</small>
        </label>

        {agent && (
          <fieldset className="tool-permissions">
            <legend>Tool permissions</legend>
            {toolsError && <p className="error">{toolsError}</p>}
            {!tools && !toolsError && <p className="empty">Loading…</p>}
            {tools?.filter((t) => !t.connector).map(toolRow)}
            {[...new Set(tools?.flatMap((t) => t.connector ?? []))].map((kind) => (
              <div className="tool-group" key={kind}>
                <h3>{connectors?.find((c) => c.kind === kind)?.name ?? kind}</h3>
                {tools?.filter((t) => t.connector === kind).map(toolRow)}
              </div>
            ))}
          </fieldset>
        )}

        {error && <p className="error">{error}</p>}

        <div className="actions">
          <button type="submit" className="primary" disabled={busy || providers.length === 0}>
            {agent ? 'Save' : 'Create agent'}
          </button>
          <button type="button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          {agent && (
            <button type="button" className="danger" onClick={remove} disabled={busy}>
              Delete
            </button>
          )}
        </div>
      </form>
      {agent && <Computer key={agent.id} agent={agent} />}
      {agent && <Browser key={`browser-${agent.id}`} agent={agent} />}
      {agent && <Connectors agent={agent} connectors={connectors} error={connectorsError} />}
    </div>
  );
}
