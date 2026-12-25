# Voice input in chat

A mic button in the chat composer: tap to record, tap again to stop. The backend transcribes the
recording in English with the agent's speech-to-text (STT) model, and the web app sends the text as
an ordinary user message, exactly as if it had been typed and Send pressed. STT models are listed
per provider in `config/models.json` next to the LLMs, with an optional price per minute. Each
agent picks one in Settings, and each transcription's cost shows as a **Voice** row on the Usage
screen. The audio is never stored.

## Outcome

**What you get:**

- A **Voice input** choice in each agent's Settings, under provider, model and level: Off, or one
  of the STT models whose provider key is set (ElevenLabs Scribe v3, OpenAI's transcription models).
- A mic button next to Send in that agent's chat. Tap it: it turns red and counts up the time. Tap
  again, or reach 5 minutes, and what you said arrives in the chat as your message and the agent
  answers. An X beside the red button throws the recording away instead.
- A **Voice** row under the agent on the Usage screen, with the minutes transcribed and their cost.

**How to verify:**

- With `ELEVENLABS_API_KEY` unset, the Voice input list offers only OpenAI models; set the key,
  restart, and Scribe v3 appears. An agent set to Off shows no mic button.
- On the iPhone PWA and on a desktop browser, record a sentence and stop: the sentence appears as a
  user message (same look as a typed one) and the agent answers. The mic is hidden while it answers.
- Deny the microphone permission, or tap stop straight after start: a short error shows under the
  messages and nothing is sent. Start a recording and tap X: nothing is sent and no Voice cost is
  added. Leave a recording running: it stops by itself at 5:00 and sends.
- After a few recordings, the Usage screen's Today shows a Voice row for that agent whose cost is
  minutes × the config price (or *unpriced* for a model without a price).

## Key decisions

- **STT models live in `config/models.json`, under a `stt` list per provider** (extends). Each
  provider entry may carry `"stt": [{ "id", "name", "price": { "perMinute" } }]` beside its LLM
  `"models"`; a later `"tts"` list sits beside it the same way. ElevenLabs gets its own entry with
  only `stt`. One file, shared provider names, and adding a model stays a config change.
- **Transcription goes through the AI SDK's `experimental_transcribe`** (reuses + new dependency).
  `openai.transcription(id)` from the existing `@ai-sdk/openai`, and `elevenlabs.transcription(id)`
  from a new `@ai-sdk/elevenlabs` (3.x, built on the same `@ai-sdk/provider` 4.0.43 as the other
  provider packages). No hand-written HTTP client.
- **Transcribe is a separate endpoint; sending stays the normal chat path** (new).
  `POST /api/agents/:id/transcribe` takes the raw audio and returns `{ text }`; the web app then calls
  the same `sendMessage({ text })` that Send uses. The message is stored, compacted, screened and
  answered exactly like a typed one, and `/chat` doesn't change.
- **Per-agent `sttProvider` / `sttModel` columns, null = Off** (extends). Same shape as
  `screenerProvider` / `screenerModel`. New and existing agents start Off.
- **New `transcriptions` table for cost** (new). One row per call that returned a transcript
  (blank included): agent, provider, model, seconds, cost (null when unpriced). Not on `messages`:
  a transcription with no speech has no message but was still charged. A call that times out or
  fails after upload may be charged by the provider without a row; the changelog names this gap.
- **Duration comes from the provider when it reports one, else from the client's timer** (new).
  OpenAI's gpt-4o transcribe models don't return a duration, so the web app sends the recorded
  seconds; the backend caps them at 300 and prefers `durationInSeconds` from the result when present.
- **Recording with `MediaRecorder`, in whatever format the browser makes** (new). Opus in WebM on
  Chrome/Firefox, AAC in MP4 on Safari/iOS; both providers accept both, so there's no transcoding.

## Goals

- Talk to an agent instead of typing, mostly on the phone, with as few taps as typing-and-Send.
- STT models configured exactly like LLMs: by config, per provider, offered only with a key set.
- Every transcription's cost visible per agent.

## Non-goals

- Text-to-speech; only the config layout leaves room for it.
- Reviewing or editing the transcript before it's sent, hands-free or continuous voice, wake words.
- Languages other than English; storing or replaying audio; the browser's built-in recognition.
- An app-wide STT setting; voice anywhere but the chat composer.
- Voice cost counting towards the daily task budget (`taskCostToday`) or the Tasks panel's
  "today" figure (`chatCostToday`). Voice is chat-side and shows only on Usage.

## Design

### Config and backend registry

`config/models.json` gains `stt` lists:

```json
"openai": { "name": "OpenAI", "models": [ … ],
  "stt": [ { "id": "gpt-4o-transcribe", "name": "GPT-4o Transcribe", "price": { "perMinute": 0.006 } },
           { "id": "gpt-4o-mini-transcribe", "name": "GPT-4o mini Transcribe", "price": { "perMinute": 0.003 } } ] },
"elevenlabs": { "name": "ElevenLabs",
  "stt": [ { "id": "scribe_v3", "name": "Scribe v3", "price": { "perMinute": 0.0067 } } ] }
```

`llm.ts`'s loader treats a missing `models` as empty, so `priceFor` and `contextWindowFor` don't
throw on the ElevenLabs entry, and `availableProviders()` already skips providers outside its
`providers` map. A new `backend/src/speech.ts` owns STT, mirroring `llm.ts`:

- a `sttProviders` map: `openai` (`OPENAI_API_KEY`, `openai.transcription`) and `elevenlabs`
  (`ELEVENLABS_API_KEY`, `elevenlabs.transcription`), each with its English option
  (`{ openai: { language: 'en' } }`, `{ elevenlabs: { languageCode: 'en' } }`);
- `availableSttProviders()`: providers with a key and at least one `stt` model, served by a new
  `GET /api/stt-models` (kept apart from `/api/models` so that response doesn't change shape);
- `sttPriceFor(provider, id)`, validated like `priceFor`;
- `transcribeAudio(agent, audio, clientSeconds)`: resolves the agent's model (an error if it's
  Off, unknown or its key is missing), calls `experimental_transcribe` with a 60 s abort, writes the
  `transcriptions` row and returns the trimmed text. A `sttOverride` hook like `modelOverride`
  lets tests stub the provider.

`ELEVENLABS_API_KEY=` joins `.env.example` under the other keys.

### Agent settings

`agents` gains nullable `stt_provider` and `stt_model` (migration `0017`). `agentInput` /
`agentPatch` accept them as a pair. PATCH checks the pair only when it differs from the stored
one: a new pair must be in `availableSttProviders()` or null/null (Off), else 400; an unchanged
pair is accepted, usable or not, because `AgentSettings.tsx` saves the whole form. A saved model
whose key later disappears stays saved but is unusable: the mic hides and `/transcribe` answers 400.

In `AgentSettings.tsx`, a **Voice input** select under the `ModelPicker`: "Off", then one option per
STT model labelled "Provider · Model", grouped by provider. When the agent's saved pair is no
longer offered, the select also lists it, marked "(unavailable)", so it can be switched to Off. The
select is hidden only when no STT provider has a key and the agent has no saved pair; a one-line
hint then names the keys.

### The transcribe endpoint

`POST /api/agents/:id/transcribe?seconds=<n>`, body the raw recording with its `audio/*` content
type (a route-level buffer parser, `bodyLimit` 25 MB, OpenAI's upload limit; 5 minutes of AAC is
about 5 MB). It returns `{ text }`, `400` when the agent has no usable STT model or the body is
empty, `422` "No speech was heard." when the transcript is blank, `502` with the provider's message
on failure. The audio is held in memory for the call only, never written to disk or the database,
and nothing is logged with it. The blank-transcript case still writes its cost row, since the
provider charged for it.

### The mic button

In `Chat.tsx`'s composer, between the textarea and Send, shown only when the agent's
`sttProvider`/`sttModel` is in `/api/stt-models` and `busy` is false (Stop shows instead while an
answer streams). A small `useRecorder` hook holds the states:

- **idle** → tap: `getUserMedia({ audio: true })`, pick the first `MediaRecorder.isTypeSupported`
  of `audio/webm;codecs=opus`, `audio/mp4`, start recording.
- **recording**: the button is red and shows elapsed `m:ss`, with an **X** beside it. Tap the red
  button, or reach 5:00, to stop and send; tap X to stop and discard without transcribing (no
  call, no cost). The tracks are stopped at once either way, so the OS mic indicator goes away.
  Leaving the chat or switching agent discards the recording. If the page is hidden mid-recording
  (`visibilitychange`; iOS stops capture in the background), it stops and discards, with
  "Nothing was recorded."
- **transcribing**: the button is disabled with a spinner, and Send and Enter are disabled too, so
  nothing can start an answer before the transcript lands. On `{ text }` the hook calls the same
  path as `submit()` with that text, leaving whatever was typed in the textarea untouched. Leaving
  the chat or switching agent while it transcribes discards the result.

A refused permission ("Microphone access was refused."), a recording under half a second or with
no data ("Nothing was recorded."), or a failed `/transcribe` shows its message in the chat's error
slot, and nothing is sent. Recording needs a secure context, which the tailnet HTTPS address gives;
on iOS this works in the installed PWA (iOS may ask for the mic again after the app restarts).

### Usage

`usageReport` reads `transcriptions` grouped by agent and adds a `{ kind: 'voice', seconds, … }`
row after the tasks and before Screening, only when the agent had any in the range. Its tokens are
zero; `unpriced` is any row with a null cost; and `hasUsage` also counts seconds, so an unpriced
voice-only agent still shows. `Usage.tsx` labels it "Voice", shows the minutes (e.g. "3.2 min") in
the tokens columns and the cost as usual, and the footnote gains "Voice is speech-to-text, priced
per minute."

### Docs

MVP.md gets a short **Voice input** section in scope; ARCHITECTURE.md §9 (Frontend) gets one line.
A changelog entry `voice-input` records the choices above, and lists as a known gap that a
timed-out or failed transcription may be charged by the provider without a `transcriptions` row,
so the Voice row can under-report.

## Open questions

- **Q:** Is `scribe_v3` ElevenLabs' exact model id, and what is its price per minute? **Default:**
  the builder checks ElevenLabs' docs; the config values above are placeholders until then, and a
  wrong price is a config fix.
- **Q:** Should a new agent start with voice on (the first available STT model) instead of Off?
  **Default:** Off; it's one select in Settings, and an agent never pays for a provider you didn't pick.
- **Q:** Should the mic stay usable while text is typed in the box? **Default:** yes; the
  transcript goes as its own message and the typed text stays put.

## Alternatives considered

- **A separate `config/speech.json`.** Cleaner split, but a second file listing the same providers,
  and the brief asked for the LLM setup. Rejected.
- **Upload the audio to `/chat` and transcribe there.** One request instead of two, but it changes
  the chat contract (multipart or base64 in JSON) and mixes a provider failure into the answer
  stream. Rejected: two calls keep "send as if typed" literally true.
- **Store voice cost on the user message.** Leaves no record for a blank transcript the provider
  still charged, and puts a cost on a user row where Usage doesn't look. Rejected.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Multi-agent: the lead plus 1 chunk, in sequence.** The lead builds the backend:
  `config/models.json`, `speech.ts`, the migration and agent fields, `/api/stt-models`,
  `/transcribe`, the Usage row in `usage.ts`, and `api.ts`'s types, which settle the contract. Then a
  subagent builds the frontend against it: the `useRecorder` hook and mic button in `Chat.tsx`, the
  Voice input select in `AgentSettings.tsx`, and the Voice row in `Usage.tsx`. The lead does the docs
  and the end-to-end pass on the phone.
- **Opus 5.5 lead, Sonnet 5.5 for the frontend.** The backend carries the `(new)` decisions; the UI
  transcribes a settled API and states.
