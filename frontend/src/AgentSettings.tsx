import { Search } from 'lucide-react';
import { useEffect, useState, type CSSProperties, type FormEvent } from 'react';
import { agentIcon, searchAgentIcons } from './agentIcons';
import {
  api,
  RISK_LEVELS,
  type Agent,
  type AgentInput,
  type ConnectorInfo,
  type ProviderOption,
  type RiskLevel,
  type SttProvider,
  type Tool,
} from './api';
import { Browser } from './Browser';
import { Computer } from './Computer';
import { Connectors } from './connectors/Connectors';
import { ModelPicker } from './ModelPicker';
import { Monogram, monogramHue } from './Monogram';
import { ScreeningSettings } from './Screening';
import { parseSttValue, sttOptions, sttValue } from './sttOptions';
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
  /** The Screening section saved on its own. */
  onScreeningSaved?: (agent: Agent) => void;
  onDeleted: (id: string) => void;
  onCancel: () => void;
};

function VoiceInput({
  providers,
  form,
  onChange,
}: {
  providers: SttProvider[];
  form: AgentInput;
  onChange: (pair: { sttProvider: string | null; sttModel: string | null }) => void;
}) {
  const options = sttOptions(providers, { provider: form.sttProvider, model: form.sttModel });
  if (options.hidden) {
    return <p className="notice">Voice input needs OPENAI_API_KEY or ELEVENLABS_API_KEY in .env.</p>;
  }
  return (
    <label className="field">
      <span>Voice input</span>
      <select
        value={sttValue(form.sttProvider, form.sttModel)}
        onChange={(e) => onChange(parseSttValue(e.target.value))}
      >
        <option value="">Off</option>
        {options.groups.map((g) => (
          <optgroup key={g.provider} label={g.provider}>
            {g.options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </label>
  );
}

const searchNames: Record<string, string> = {
  anthropic: 'Anthropic web search',
  openai: 'OpenAI web search',
  google: 'Google Search',
};

export function AgentSettings({ agent, providers, onSaved, onScreeningSaved, onDeleted, onCancel }: Props) {
  const firstProvider = providers[0];
  const [form, setForm] = useState<AgentInput>(
    (agent && { ...agent, dailyBudgetUsd: Number(agent.dailyBudgetUsd ?? 10) }) ?? {
      name: '',
      instructions: '',
      provider: firstProvider?.id ?? '',
      model: firstProvider?.models[0]?.id ?? '',
      level: 'default',
      webAccess: true,
      icon: null,
      hue: null,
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

  const [stt, setStt] = useState<SttProvider[]>();
  const [connectors, setConnectors] = useState<ConnectorInfo[]>();
  const [connectorsError, setConnectorsError] = useState<string>();

  useEffect(() => {
    api.sttModels().then(setStt, () => setStt([]));
  }, []);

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
      // The Screening section saves by itself; the copy in this form may be stale.
      for (const key of ['screening', 'screenOutgoing', 'zoneDefaultsAt', 'screenerProvider', 'screenerModel', 'screeningSince'] as const) {
        delete (input as Partial<Agent>)[key];
      }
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

        <AgentLook
          id={agent?.id}
          name={form.name}
          icon={form.icon}
          hue={form.hue}
          onChange={(look) => setForm({ ...form, ...look })}
        />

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

        {stt && <VoiceInput providers={stt} form={form} onChange={(pair) => setForm({ ...form, ...pair })} />}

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
      {agent && (
        <ScreeningSettings key={`screening-${agent.id}`} agent={agent} providers={providers} onSaved={(a) => onScreeningSaved?.(a)} />
      )}
      {agent && <Browser key={`browser-${agent.id}`} agent={agent} />}
      {agent && <Connectors agent={agent} connectors={connectors} error={connectorsError} />}
    </div>
  );
}

/** The colour swatches: hues at the tile's own softness (docs/specs/2026-12-24-choose-an-icon-and-colour-for-each-agent.md). */
const SWATCHES: readonly (readonly [hue: number, name: string])[] = [
  [8, 'Red'],
  [28, 'Orange'],
  [46, 'Amber'],
  [95, 'Olive'],
  [145, 'Green'],
  [178, 'Teal'],
  [205, 'Sky'],
  [228, 'Blue'],
  [262, 'Violet'],
  [300, 'Plum'],
  [335, 'Pink'],
];

const firstLetter = (name: string) => [...name.trim()][0]?.toUpperCase() ?? '?';

/** The "Icon and colour" box. Changes only the form; Save stores them with the rest. */
function AgentLook({
  id,
  name,
  icon,
  hue,
  onChange,
}: {
  /** Undefined for an agent not created yet: no id, so no automatic colour to preview. */
  id: string | undefined;
  name: string;
  icon: string | null;
  hue: number | null;
  onChange: (look: { icon: string | null; hue: number | null }) => void;
}) {
  const [query, setQuery] = useState('');
  const matches = searchAgentIcons(query);
  const letter = firstLetter(name);
  // A stored name the curated set no longer has draws the letter, so the letter is what's chosen.
  const shownIcon = agentIcon(icon) ? icon : null;
  const swatchName = SWATCHES.find(([h]) => h === hue)?.[1];
  const colour = hue == null ? 'Automatic colour' : swatchName ? `${swatchName} background` : `Custom colour (hue ${hue})`;

  return (
    <fieldset className="agent-look">
      <legend>Icon and colour</legend>
      <div className="look-top">
        <Monogram agent={{ id: id ?? '', name, icon, hue }} size="lg" neutral={!id} />
        <div className="what">
          <strong>{shownIcon ? `Icon: ${shownIcon.replace(/-/g, ' ')}` : `Letter: ${letter}`}</strong>
          <small>{colour}</small>
        </div>
        {(icon !== null || hue !== null) && (
          <button type="button" onClick={() => onChange({ icon: null, hue: null })}>
            Use letter and automatic colour
          </button>
        )}
      </div>

      <div>
        <p className="sub-label">Icon</p>
        <div className="icon-search">
          <Search strokeWidth={1.8} aria-hidden />
          <input
            type="search"
            aria-label="Search icons"
            placeholder="Search icons, e.g. mail, food, money"
            autoComplete="off"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
          />
        </div>
        <div className="icon-grid" role="group" aria-label="Icons">
          {!query.trim() && (
            <button type="button" title="The first letter of the name" aria-label="Letter" aria-pressed={!shownIcon} onClick={() => onChange({ icon: null, hue })}>
              <span className="letter">{letter}</span>
            </button>
          )}
          {matches.map(([iconName, Icon]) => (
            <button
              type="button"
              key={iconName}
              title={iconName.replace(/-/g, ' ')}
              aria-label={iconName}
              aria-pressed={icon === iconName}
              onClick={() => onChange({ icon: iconName, hue })}
            >
              <Icon strokeWidth={1.8} aria-hidden />
            </button>
          ))}
          {matches.length === 0 && <p className="none">No icon matches “{query.trim()}”.</p>}
        </div>
      </div>

      <div>
        <p className="sub-label">Colour</p>
        <div className="swatches" role="group" aria-label="Colour">
          <button
            type="button"
            className="auto"
            style={id ? ({ '--h': monogramHue(id) } as CSSProperties) : undefined}
            aria-pressed={hue === null}
            onClick={() => onChange({ icon, hue: null })}
          >
            <i className={id ? undefined : 'neutral'} />
            Automatic
          </button>
          {SWATCHES.map(([h, swatch]) => (
            <button
              type="button"
              key={h}
              style={{ '--h': h } as CSSProperties}
              title={swatch}
              aria-label={swatch}
              aria-pressed={hue === h}
              onClick={() => onChange({ icon, hue: h })}
            />
          ))}
        </div>
      </div>
    </fieldset>
  );
}
