import type { ProviderOption } from './api';

export type Selection = { provider: string; model: string; level: string };

type Props = {
  providers: ProviderOption[];
  value: Selection;
  onChange: (next: Selection) => void;
  compact?: boolean;
  disabled?: boolean;
};

const LEVEL_LABELS: Record<string, string> = {
  default: 'Default',
  none: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

export function levelLabel(level?: string): string {
  return level ? (LEVEL_LABELS[level] ?? level) : '';
}

/** Provider → model → level. Changing provider or model resets to a valid choice. */
export function ModelPicker({ providers, value, onChange, compact, disabled }: Props) {
  const provider = providers.find((p) => p.id === value.provider);
  const model = provider?.models.find((m) => m.id === value.model);
  const levels = model?.levels ?? ['default'];

  const pickProvider = (id: string) => {
    const first = providers.find((p) => p.id === id)?.models[0];
    onChange({ provider: id, model: first?.id ?? '', level: 'default' });
  };
  const pickModel = (id: string) => {
    const next = provider?.models.find((m) => m.id === id);
    const level = next?.levels.includes(value.level) ? value.level : 'default';
    onChange({ ...value, model: id, level });
  };

  return (
    <div className={compact ? 'picker picker-compact' : 'picker'}>
      <label>
        {!compact && <span>Provider</span>}
        <select value={value.provider} onChange={(e) => pickProvider(e.target.value)} disabled={disabled}>
          {!provider && <option value={value.provider}>{value.provider || 'Choose…'} (unavailable)</option>}
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        {!compact && <span>Model</span>}
        <select value={value.model} onChange={(e) => pickModel(e.target.value)} disabled={disabled || !provider}>
          {provider && !model && <option value={value.model}>{value.model} (not configured)</option>}
          {provider?.models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        {!compact && <span>Level</span>}
        <select
          value={levels.includes(value.level) ? value.level : 'default'}
          onChange={(e) => onChange({ ...value, level: e.target.value })}
          disabled={disabled || levels.length < 2}
          title="Reasoning level"
        >
          {levels.map((l) => (
            <option key={l} value={l}>
              {levelLabel(l)}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
