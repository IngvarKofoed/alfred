import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { anthropic, anthropicModelCapabilities } from '@ai-sdk/anthropic';
import { google, googleModelCapabilities } from '@ai-sdk/google';
import { openai, openaiModelCapabilities } from '@ai-sdk/openai';
import type { LanguageModel } from 'ai';

/** Values of the AI SDK's provider-independent `reasoning` call option. */
type SdkReasoning = 'provider-default' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
const SDK_LEVELS: readonly string[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** An agent's level: 'default' (let the provider decide) or an SDK reasoning level. */
export type Level = 'default' | Exclude<SdkReasoning, 'provider-default'>;

type ReasoningCaps = { support?: boolean | string; efforts?: readonly string[]; canDisable?: boolean };

const providers = {
  anthropic: {
    envKey: 'ANTHROPIC_API_KEY',
    model: (id: string) => anthropic(id),
    caps: (id: string) => anthropicModelCapabilities(id),
  },
  openai: {
    envKey: 'OPENAI_API_KEY',
    model: (id: string) => openai(id),
    caps: (id: string) => openaiModelCapabilities(id),
  },
  google: {
    envKey: 'GOOGLE_GENERATIVE_AI_API_KEY',
    model: (id: string) => google(id),
    caps: (id: string) => googleModelCapabilities(id),
  },
} as const;

export type ProviderId = keyof typeof providers;

type ModelsFile = Record<string, { name: string; models: { id: string; name: string }[] }>;

const modelsFile = process.env.MODELS_FILE ?? resolve(import.meta.dirname, '../../config/models.json');
const modelsConfig = JSON.parse(readFileSync(modelsFile, 'utf8')) as ModelsFile;

function isProvider(p: string): p is ProviderId {
  return Object.hasOwn(providers, p);
}

function hasKey(p: ProviderId): boolean {
  return Boolean(process.env[providers[p].envKey]);
}

/** Levels a model accepts, from the SDK's model catalog. Unknown models get only 'default'. */
export function levelsFor(provider: ProviderId, modelId: string): Level[] {
  const caps = providers[provider].caps(modelId) as { endpoints: Record<string, unknown> } | undefined;
  const language = Object.values(caps?.endpoints ?? {}).find(
    (e): e is { operation: string; capabilities: { reasoning?: ReasoningCaps } } =>
      (e as { operation?: string } | undefined)?.operation === 'language',
  );
  const r = language?.capabilities.reasoning;
  // 'unknown' support with listed efforts (e.g. gemini-2.5-flash) still maps to a thinking setting.
  if (!r || r.support === false || !(r.support === true || r.efforts?.length)) return ['default'];
  const levels = new Set<string>(r.efforts ?? []);
  if (r.canDisable) levels.add('none');
  return ['default', ...SDK_LEVELS.filter((l) => levels.has(l))] as Level[];
}

export type ModelOption = { id: string; name: string; levels: Level[] };
export type ProviderOption = { id: ProviderId; name: string; models: ModelOption[] };

/** Providers from config/models.json whose API key is set. */
export function availableProviders(): ProviderOption[] {
  return Object.entries(modelsConfig)
    .filter((entry): entry is [ProviderId, ModelsFile[string]] => isProvider(entry[0]) && hasKey(entry[0]))
    .map(([id, p]) => ({
      id,
      name: p.name,
      models: p.models.map((m) => ({ ...m, levels: levelsFor(id, m.id) })),
    }));
}

export class ModelSelectionError extends Error {}

/** Resolves an agent's provider/model/level to SDK call settings, or throws ModelSelectionError. */
export function resolveModel(
  provider: string,
  modelId: string,
  level: string,
): { model: LanguageModel; reasoning: SdkReasoning; level: Level } {
  if (!isProvider(provider)) throw new ModelSelectionError(`Unknown provider "${provider}".`);
  if (!hasKey(provider)) {
    throw new ModelSelectionError(`No API key for ${provider}: set ${providers[provider].envKey} in .env.`);
  }
  const levels = levelsFor(provider, modelId);
  const effective = (levels as string[]).includes(level) ? (level as Level) : 'default';
  return {
    model: providers[provider].model(modelId),
    reasoning: effective === 'default' ? 'provider-default' : effective,
    level: effective,
  };
}
