import type { SttProvider } from './api';

export type SttGroup = { provider: string; options: { value: string; label: string }[] };

export type SttOptions = {
  /** Provider groups after the Off option; the saved pair is in its own group when no longer offered. */
  groups: SttGroup[];
  /** The saved pair isn't offered any more (it is listed so it can be switched to Off). */
  unavailable: boolean;
  /** No select at all: nothing is offered and nothing is saved. */
  hidden: boolean;
};

/** A select value for a pair; '' is Off. */
export const sttValue = (provider: string | null | undefined, model: string | null | undefined) =>
  provider && model ? JSON.stringify([provider, model]) : '';

export function parseSttValue(value: string): { sttProvider: string | null; sttModel: string | null } {
  if (!value) return { sttProvider: null, sttModel: null };
  const [sttProvider, sttModel] = JSON.parse(value) as [string, string];
  return { sttProvider, sttModel };
}

export function sttOptions(
  providers: SttProvider[],
  saved: { provider: string | null | undefined; model: string | null | undefined },
): SttOptions {
  const groups: SttGroup[] = providers
    .filter((p) => p.models.length > 0)
    .map((p) => ({
      provider: p.name,
      options: p.models.map((m) => ({ value: sttValue(p.id, m.id), label: `${p.name} · ${m.name}` })),
    }));
  const savedValue = sttValue(saved.provider, saved.model);
  const unavailable = Boolean(savedValue) && !groups.some((g) => g.options.some((o) => o.value === savedValue));
  if (unavailable) {
    groups.push({
      provider: 'Saved',
      options: [{ value: savedValue, label: `${saved.provider} · ${saved.model} (unavailable)` }],
    });
  }
  return { groups, unavailable, hidden: groups.length === 0 };
}
