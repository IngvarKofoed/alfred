# Alfred — MVP

The smallest version of Alfred worth running: **multiple agents, each with its own configuration and one ongoing conversation, and a free choice of LLM provider, model and reasoning level.** It is for testing only.

The MVP is a strict subset of [ARCHITECTURE.md](ARCHITECTURE.md). Everything it builds stays in the long-term design. Everything it leaves out can be added later without rework.

## In scope

### Agents

- Create, edit and delete agents.
- Each agent has its own configuration:

| Field | Description |
|---|---|
| `name` | Display name |
| `instructions` | Personality and standing instructions; becomes the system prompt |
| `provider` | LLM provider, e.g. `anthropic`, `openai`, `google` |
| `model` | Model id from the provider's model list |
| `level` | Reasoning level: `default` or one the model supports (see below) |

### Conversation

- Each agent has **one ongoing conversation**. There is no "new conversation".
- Answers stream into the UI.
- All messages are stored in Postgres.
- Each assistant message records the `provider`, `model` and `level` that produced it, plus its token usage.
- Provider, model and level can be changed at any time. The change applies from the next message on.
- **The full history is sent to the model on every turn.** There is no compaction or truncation. A long conversation will get slower and more expensive, and will eventually hit the model's context limit. This is accepted for the MVP. A context-limit error is shown in the UI rather than handled.

### Providers, models and levels

- Built on the Vercel AI SDK, with one provider package each for Anthropic, OpenAI and Google.
- API keys and other secrets live in a `.env` file in the repository root (template: `.env.example`, never committed): `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`. A provider is offered in the UI only if its key is set.
- Models are listed per provider in `config/models.json`, with an id and a display name. Adding a model is a config change, not a code change.
- `level` uses the AI SDK's provider-independent `reasoning` option, which each provider package translates to its own setting (thinking/effort, `reasoningEffort`, `thinkingConfig`).
- The levels offered for a model come from the AI SDK's built-in model catalog: `default` (the provider decides), plus whichever of `none`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max` the model supports. Models without reasoning, or not in the catalog, offer only `default`. A stored level the model doesn't support falls back to `default`.

### Scheduled tasks

Specified in [specs/2026-12-22-scheduled-tasks.md](specs/2026-12-22-scheduled-tasks.md).

- Agents create, list, change and cancel their own tasks with tools (cron in `TZ`, or a single time; at most every 15 minutes; at most 20 per agent). Each agent has a Tasks panel where the user can pause, resume, run now, cancel and delete.
- A run doesn't post into the conversation. The agent calls `notify_user` when there's something to tell, which posts a message and sends Web Push. Alfred makes its own VAPID key pair on first use and keeps it in Postgres.
- A daily cost cap per agent (default $10) on task runs only, from per-model prices in `config/models.json`. Models without a price can't run tasks.
- Scheduling runs in the backend from Postgres, not Redis/BullMQ.

### Web app

Three screens, responsive for desktop and mobile:

1. **Agent list:** all agents, with a button to create one.
2. **Agent settings:** name, instructions, provider, model and level.
3. **Chat:** the agent's conversation, with a compact provider/model/level picker.

### Running it

- Docker Compose with three services: backend, frontend and Postgres. `restart: unless-stopped`.
- In local development (`npm run dev`), the backend uses an embedded PGlite database in `data/` when `DATABASE_URL` is not set, so no Postgres install is needed.
- In local development, Vite serves HTTPS on the machine's Tailscale IP only, with the machine's tailnet certificate (`tailscale cert`). The backend listens on localhost only.
- The web app is an installable PWA: web manifest, icons and a service worker. The service worker caches nothing; it exists for installability and for Web Push later.
- Reached through Tailscale (`tailscale serve`). No login: only devices on the user's tailnet can reach it.

## Stack

| Component | Technology |
|---|---|
| Backend | Node.js / TypeScript / Fastify |
| LLM | Vercel AI SDK (Anthropic, OpenAI, Google providers) |
| Database | PostgreSQL via Drizzle |
| Streaming | SSE |
| Frontend | React / TypeScript / Vite |
| Infrastructure | Docker Compose, Tailscale |

## Out of scope

Execution containers, the browser and takeover, MCP, Redis/BullMQ, durable runs, memory, context compaction, approvals, platform-wide or monthly budgets, quiet hours, authentication.

## Likely next step

Redis/BullMQ, once task runs need retries, queueing or recovery mid-step; memory and context compaction, once long conversations get expensive.
