/**
 * Speech-to-text for voice input in chat (docs/specs/2026-12-25-voice-input-in-chat.md). STT models
 * are the `stt` lists in config/models.json, beside the LLMs; a provider is offered only with its
 * key set. The audio is held in memory for the call only: never written to disk or the database,
 * and never logged.
 */
import { elevenlabs } from '@ai-sdk/elevenlabs';
import { openai } from '@ai-sdk/openai';
import { NoTranscriptGeneratedError, transcribe, type TranscriptionModel } from 'ai';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from './db/client.js';
import { type Agent, transcriptions } from './db/schema.js';
import { modelsConfig } from './llm.js';

const sttProviders = {
  openai: {
    envKey: 'OPENAI_API_KEY',
    model: (id: string): TranscriptionModel => openai.transcription(id),
    english: { openai: { language: 'en' } },
  },
  elevenlabs: {
    envKey: 'ELEVENLABS_API_KEY',
    model: (id: string): TranscriptionModel => elevenlabs.transcription(id),
    english: { elevenlabs: { languageCode: 'en' } },
  },
} as const;

export type SttProviderId = keyof typeof sttProviders;

/** Recordings stop at 5 minutes in the web app; client-reported seconds are capped at this. */
export const MAX_SECONDS = 300;
/** The provider call's limit. */
export const TRANSCRIBE_TIMEOUT_MS = 60_000;
/** OpenAI's upload limit; 5 minutes of AAC is about 5 MB. */
export const AUDIO_BODY_LIMIT = 25 * 1024 * 1024;
export const NO_SPEECH = 'No speech was heard.';

function isSttProvider(p: string): p is SttProviderId {
  return Object.hasOwn(sttProviders, p);
}

function hasKey(p: SttProviderId): boolean {
  return Boolean(process.env[sttProviders[p].envKey]);
}

function sttModelsOf(provider: string) {
  const entry = Object.hasOwn(modelsConfig, provider) ? modelsConfig[provider] : undefined;
  return entry?.stt ?? [];
}

export type SttModelOption = { id: string; name: string; priced: boolean };
export type SttProviderOption = { id: SttProviderId; name: string; models: SttModelOption[] };

/** Providers with a key set and at least one `stt` model, for `GET /api/stt-models`. */
export function availableSttProviders(): SttProviderOption[] {
  return Object.entries(modelsConfig)
    .filter(([id]) => isSttProvider(id) && hasKey(id))
    .map(([id, p]) => ({
      id: id as SttProviderId,
      name: p.name,
      models: (p.stt ?? []).map((m) => ({ id: m.id, name: m.name, priced: sttPriceFor(id, m.id) !== undefined })),
    }))
    .filter((p) => p.models.length > 0);
}

/** USD per minute from config/models.json, if the model has a valid price. */
export function sttPriceFor(provider: string, modelId: string): number | undefined {
  const n = sttModelsOf(provider).find((m) => m.id === modelId)?.price?.perMinute;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;
}

function isAvailable(provider: string, model: string): boolean {
  return availableSttProviders().some((p) => p.id === provider && p.models.some((m) => m.id === model));
}

type SttFields = { sttProvider: string | null; sttModel: string | null };

/**
 * Why the agent's voice input setting can't be saved, or undefined. A half pair is refused. A
 * pair is checked only when it differs from the stored one: a new pair must be available, or
 * null/null (Off); an unchanged pair is kept even if its key has gone, since Settings saves the
 * whole form.
 */
export function sttRefusal(before: SttFields | null, patch: Partial<SttFields>): string | undefined {
  if (patch.sttProvider === undefined && patch.sttModel === undefined) return undefined;
  if (patch.sttProvider === undefined || patch.sttModel === undefined) return 'Send sttProvider and sttModel together.';
  const { sttProvider: provider, sttModel: model } = patch;
  if (provider === null && model === null) return undefined;
  if (provider === null || model === null) return 'Choose both a voice input provider and model, or Off.';
  if (before && before.sttProvider === provider && before.sttModel === model) return undefined;
  if (!isAvailable(provider, model)) {
    return isSttProvider(provider) && !hasKey(provider) && sttModelsOf(provider).some((m) => m.id === model)
      ? `No API key for ${provider}: set ${sttProviders[provider].envKey} in .env.`
      : `Unknown voice input model "${provider}/${model}".`;
  }
  return undefined;
}

/** The agent has no usable STT model: Off, unknown, or its key is missing. */
export class SttUnusableError extends Error {}

/** Tests only: the transcription model to use instead of the provider's. The key check still applies. */
export const sttOverride: { fn?: (provider: SttProviderId, modelId: string) => TranscriptionModel } = {};

/**
 * Transcribes one recording in English with the agent's STT model, records its cost and returns
 * the trimmed text (blank when nothing was said). The seconds are the provider's duration when it
 * reports one, else the client's timer capped at MAX_SECONDS.
 */
export async function transcribeAudio(
  agent: Pick<Agent, 'id' | 'sttProvider' | 'sttModel'>,
  audio: Uint8Array,
  clientSeconds: number | undefined,
): Promise<string> {
  const provider = agent.sttProvider;
  const modelId = agent.sttModel;
  if (!provider || !modelId) throw new SttUnusableError('Voice input is off for this agent. Turn it on in Settings.');
  if (!isSttProvider(provider) || !sttModelsOf(provider).some((m) => m.id === modelId)) {
    throw new SttUnusableError(`Unknown voice input model "${provider}/${modelId}". Choose another in Settings.`);
  }
  if (!hasKey(provider)) throw new SttUnusableError(`No API key for ${provider}: set ${sttProviders[provider].envKey} in .env.`);
  const model = sttOverride.fn?.(provider, modelId) ?? sttProviders[provider].model(modelId);
  let result: { text: string; durationInSeconds: number | undefined };
  try {
    result = await transcribe({
      model,
      audio,
      providerOptions: sttProviders[provider].english,
      abortSignal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
    });
  } catch (err) {
    // The provider answered without a transcript: charged like a blank one.
    if (!NoTranscriptGeneratedError.isInstance(err)) throw err;
    result = { text: '', durationInSeconds: undefined };
  }
  const reported = result.durationInSeconds;
  const seconds =
    typeof reported === 'number' && Number.isFinite(reported) && reported >= 0
      ? reported
      : Math.min(MAX_SECONDS, Math.max(0, Number.isFinite(clientSeconds) ? clientSeconds! : 0));
  const perMinute = sttPriceFor(provider, modelId);
  await db.insert(transcriptions).values({
    agentId: agent.id,
    provider,
    model: modelId,
    seconds,
    cost: perMinute === undefined ? null : (seconds / 60) * perMinute,
  });
  return result.text.trim();
}

type FindAgent = (id: string) => Promise<Agent | undefined>;

/** `GET /api/stt-models` and `POST /api/agents/:id/transcribe?seconds=<n>`. */
export function speechRoutes(app: FastifyInstance, findAgent: FindAgent): void {
  app.get('/api/stt-models', async () => availableSttProviders());

  app.register(async (scoped) => {
    // Raw audio, only on this route: the app's JSON parser and body limit stay as they are.
    scoped.addContentTypeParser(/^audio\//, { parseAs: 'buffer', bodyLimit: AUDIO_BODY_LIMIT }, (_req, body, done) => done(null, body));
    scoped.post<{ Params: { id: string }; Querystring: { seconds?: string } }>(
      '/api/agents/:id/transcribe',
      { bodyLimit: AUDIO_BODY_LIMIT },
      async (req, reply) => {
        const agent = await findAgent(req.params.id);
        if (!agent) return reply.code(404).send({ error: 'Agent not found' });
        const body = req.body;
        if (!Buffer.isBuffer(body) || body.length === 0) return reply.code(400).send({ error: 'Nothing was recorded.' });
        const parsed = z.coerce.number().finite().safeParse(req.query.seconds);
        const clientSeconds = req.query.seconds !== undefined && parsed.success ? parsed.data : undefined;
        let text: string;
        try {
          text = await transcribeAudio(agent, new Uint8Array(body.buffer, body.byteOffset, body.byteLength), clientSeconds);
        } catch (err) {
          if (err instanceof SttUnusableError) return reply.code(400).send({ error: err.message });
          // Only the message: the error may carry the request, and the request holds the audio.
          req.log.warn({ agentId: agent.id, error: providerMessage(err) }, 'transcription failed');
          return reply.code(502).send({ error: providerMessage(err) });
        }
        if (!text) return reply.code(422).send({ error: NO_SPEECH });
        return { text };
      },
    );
  });
}

function providerMessage(err: unknown): string {
  if (err instanceof Error && err.name === 'TimeoutError') return 'Transcription timed out.';
  const message = err instanceof Error ? err.message : String(err);
  return message ? `Transcription failed: ${message}` : 'Transcription failed.';
}
