# Voice input in chat

The chat composer has a mic button: the recording is transcribed in English by the agent's
speech-to-text model and sent as an ordinary user message. STT models are `stt` lists per provider
in `config/models.json` (OpenAI's transcription models, ElevenLabs Scribe v3), chosen per agent in
Settings (Off by default), and their cost shows as a Voice row on Usage.

## Detail
- **Config layout:** each provider entry may carry `stt: [{ id, name, price: { perMinute } }]` beside
  `models`; ElevenLabs has only `stt`, so `llm.ts` treats a missing `models` as empty. A later `tts`
  list fits beside it. `GET /api/stt-models` is separate so `/api/models` keeps its shape. Rejected a
  separate `config/speech.json` (the same providers listed twice).
- **Scribe v3:** model id `scribe_v3`, $0.20 per hour of audio on ElevenLabs' API price list
  (2026-12-25), stored as `perMinute: 0.00333`. `@ai-sdk/elevenlabs` is pinned to 3.0.103 so it
  shares `@ai-sdk/provider` 4.0.43 and `@ai-sdk/provider-utils` 5.0.98 with the other provider packages.
- **Separate endpoint:** `POST /api/agents/:id/transcribe?seconds=n` takes the raw `audio/*` body
  (route-level buffer parser, 25 MB limit; the app's JSON parser and limit are unchanged) and returns
  `{ text }`; 400 Off/unusable model or empty body, 422 "No speech was heard.", 502 provider failure.
  The web app then calls the same send path as Send, so the message is stored, compacted, screened and
  answered like a typed one. Rejected uploading audio to `/chat` (changes the chat contract and mixes
  provider failures into the answer stream). Uses the AI SDK's `transcribe` (the non-deprecated name of
  `experimental_transcribe` in `ai` 7.x); the format is detected from the bytes (WebM/Opus from
  Chrome and Firefox, MP4/AAC from Safari), with no transcoding.
- **Client-seconds fallback:** OpenAI's gpt-4o transcribe models report no duration, so the web app
  sends its timer and the backend caps it at 300 s; a provider-reported `durationInSeconds` wins.
- **`transcriptions` table:** one row per call that returned a transcript, blank included (the
  provider charged for it): agent, provider, model, seconds, cost (null when unpriced). Not on
  `messages`, since a blank transcript has no message. Voice cost isn't in `taskCostToday` or
  `chatCostToday`; it shows only on Usage.
- **Voice input pair:** `agents.stt_provider` / `stt_model`, both null = Off, saved as a pair. A
  changed pair must be offered (key set); an unchanged pair is accepted even if no longer usable,
  because Settings saves the whole form. A saved pair whose key went away hides the mic and is listed
  as "(unavailable)" in Settings.
- **Known gap:** a transcription that times out (60 s) or fails after the upload may still be charged
  by the provider, but writes no `transcriptions` row, so the Voice row can under-report.
- **Recording:** a hidden page (iOS stops capture in the background), leaving the chat or switching
  agent discards the recording; a recording under 0.5 s or with no data is "Nothing was recorded."
