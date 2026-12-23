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
- **The conversation is compacted before it gets too big** (see Memory and compaction below). Every message stays stored and visible; only what is sent to the model shrinks.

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

### Memory and compaction

Specified in [specs/2026-12-22-memory-and-compaction.md](specs/2026-12-22-memory-and-compaction.md).

- Each agent has a small memory of markdown files under `/memories`, stored in Postgres: `MEMORY.md` (at most 4,000 characters) is always in the prompt; topic files (at most 20,000 characters, 50 files) are listed by path and first line and read on demand. The agent edits them with one `memory` tool in the shape of Anthropic's memory tool. Task runs can only read memory. An answer that has read web content can't change memory.
- Every memory change is logged with its source (chat, the memory flush, or the user). The user sees and edits memory in a Memory panel.
- `search_history` (chat only) finds anything said in the conversation with Postgres full-text search, including compacted parts.
- Before an answer whose prompt would pass 70% of the model's `contextWindow` (from `config/models.json`, default 128,000) or 100,000 tokens, whichever is lower, Alfred runs a silent memory flush and then summarizes older turns with the agent's own model, keeping the most recent turns word for word. "Summarize now" does it on request.

### Tool risk levels and approvals

Specified in [specs/2026-12-22-tool-risk-and-approvals.md](specs/2026-12-22-tool-risk-and-approvals.md).

- Every tool call has a risk level, `read`, `write-local` or `consequential`, declared per tool (per action where a tool does several things). Per agent, a level can only be raised. An unknown tool counts as `consequential`. Provider-run tools (web search, `urlContext`) are always `read` and can't be gated.
- A `consequential` call never runs without the user's approval. The answer or task run pauses durably in Postgres, a push says "Approval needed", and the user approves or rejects (with a reason) in the chat or an Approvals inbox. The same answer then continues.
- A new chat message cancels a paused chat answer. Pending approvals expire after 24 hours. A restart keeps pending approvals; an answer that was continuing is closed, never replayed.
- Only connector write tools are `consequential` by default.

### Connectors

Specified in [specs/2026-12-23-connectors.md](specs/2026-12-23-connectors.md).

- A connector links one agent to one outside account and gives it tools; the registry lists the connectors, and each has its own settings component in the agent's settings. At most one connection per agent and connector.
- Credentials are stored encrypted (AES-256-GCM), with the key from `ALFRED_SECRET_KEY` or `data/secret.key`, never in the database.
- A gated connector call shows a card built from what the connector looked up itself, or is refused without asking.
- After private connector data, web search is off and `fetch_page` needs approval for the rest of the answer or run; in chat, creating or changing a task needs approval after untrusted or private connector content; a task touched by private data starts its runs locked down until the user unlocks it in the Tasks panel.
- **iCloud Calendar** is the first connector: an Apple ID with an app-specific password, a tick list of calendars to read and write, reading with repeating events expanded, and create, change and delete through approval (no attendees, no time change on repeating events, etag-checked).
- **Email** is the second connector ([specs/2026-12-23-email-connector.md](specs/2026-12-23-email-connector.md)): IMAP and SMTP with server names you enter and an app password (only the password is encrypted; the server settings are shown and editable). Ticked folders can be searched and read (never marking mail read); marking runs freely; sending, replying, moving and deleting (to Trash, never erased) go through approval, with cards built from the exact message or Alfred's own lookup. Plain text only, no attachments, no quoted original in replies.

### Web app

Four screens, responsive for desktop and mobile:

1. **Agent list:** all agents, with a button to create one.
2. **Agent settings:** name, instructions, provider, model and level.
3. **Chat:** the agent's conversation, with the active model and level shown in the header; they're changed in Settings.
4. **Usage:** tokens and cost per agent, split into chat and each task, over today, 7 or 30 days.

### Running it

- Docker Compose with three services: backend, frontend and Postgres. `restart: unless-stopped`.
- In local development (`npm run dev`), the backend uses an embedded PGlite database in `data/` when `DATABASE_URL` is not set, so no Postgres install is needed.
- In local development, Vite serves HTTPS on the machine's Tailscale IP only, with the machine's tailnet certificate (`tailscale cert`). The backend listens on localhost only.
- `npm run dev:auto` builds the app and serves the build (backend `npm start`, frontend `vite preview` on the same HTTPS address and port 5173), rebuilding when main moves. `npm run dev` keeps live reload.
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

Execution containers, the browser and takeover, MCP, Redis/BullMQ, durable runs (beyond the approval pause), embeddings and semantic memory search, platform-wide or monthly budgets, quiet hours, authentication.

## Likely next step

Redis/BullMQ, once task runs need retries, queueing or recovery mid-step.
