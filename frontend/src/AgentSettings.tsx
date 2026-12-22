import { useState, type FormEvent } from 'react';
import { api, type Agent, type AgentInput, type ProviderOption } from './api';
import { ModelPicker } from './ModelPicker';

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
    agent ?? {
      name: '',
      instructions: '',
      provider: firstProvider?.id ?? '',
      model: firstProvider?.models[0]?.id ?? '',
      level: 'default',
      webAccess: true,
    },
  );
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      onSaved(agent ? await api.updateAgent(agent.id, form) : await api.createAgent(form));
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

  return (
    <form className="settings" onSubmit={submit}>
      <h2>{agent ? `${agent.name} settings` : 'New agent'}</h2>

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
  );
}
