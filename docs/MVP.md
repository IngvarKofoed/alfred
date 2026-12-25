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
- **Screening and the safe zone (on by default, with the browser)** ([specs/2026-12-24-screen-untrusted-text-before-the-agent-r.md](specs/2026-12-24-screen-untrusted-text-before-the-agent-r.md), [specs/2026-12-24-safe-zone-for-screened-agents.md](specs/2026-12-24-safe-zone-for-screened-agents.md)): a per-agent screener model (the cheapest priced keyed model by default) reads each untrusted tool result first. It flags text aimed at the assistant and requests for private data to go to a third party, quoting the span it flagged. Every flag gets a **second opinion** ([specs/2026-12-24-fewer-false-flags-from-the-screener.md](specs/2026-12-24-fewer-false-flags-from-the-screener.md)), from the screener's model at its highest level or the next pricier model, or a model and level the owner picks. Only a flag it agrees with, or a failure of both, pauses for approval. Flags it passes are listed under **Overruled** in the Screening view. A screened agent has no provider web search (it searches in its browser) and no lockdown gates: private data, private tasks and a locked workspace don't make it ask; memory writes after web content are marked. An optional **Screen outgoing** setting checks URLs, typed text and commands for private data after private data was read. A Screening view lists every verdict and its cost. Base approvals are unchanged. Screening needs the browser on.

### Connectors

Specified in [specs/2026-12-23-connectors.md](specs/2026-12-23-connectors.md).

- A connector links one agent to one outside account and gives it tools; the registry lists the connectors, and each has its own settings component in the agent's settings. At most one connection per agent and connector.
- Credentials are stored encrypted (AES-256-GCM), with the key from `ALFRED_SECRET_KEY` or `data/secret.key`, never in the database.
- A gated connector call shows a card built from what the connector looked up itself, or is refused without asking.
- After private connector data, web search is off and `fetch_page` needs approval for the rest of the answer or run; in chat, creating or changing a task needs approval after untrusted or private connector content; a task touched by private data starts its runs locked down until the user unlocks it in the Tasks panel.
- **iCloud Calendar** is the first connector: an Apple ID with an app-specific password, a tick list of calendars to read and write, reading with repeating events expanded, and create, change and delete through approval (no attendees, no time change on repeating events, etag-checked).
- **Email** is the second connector ([specs/2026-12-23-email-connector.md](specs/2026-12-23-email-connector.md)): IMAP and SMTP with server names you enter and an app password (only the password is encrypted; the server settings are shown and editable). Ticked folders can be searched and read (never marking mail read); marking runs freely; sending, replying, moving and deleting (to Trash, never erased) go through approval, with cards built from the exact message or Alfred's own lookup. Plain text only, no attachments, no quoted original in replies.

### Agent computers

Specified in [specs/2026-12-23-agent-computers.md](specs/2026-12-23-agent-computers.md).

- Each agent can have its own **computer**, off by default: a persistent Docker container under gVisor (`runsc`), non-root, with no added capabilities, 2 CPUs, 2 GB memory and 512 processes. It sits on its own network (a subnet from `10.213.0.0/16`), can reach the internet but not the LAN, the tailnet or the host, and holds no secrets. Code only: the browser has its own container (below).
- A host setup script installs Docker and gVisor and the egress rules; the backend reaches Docker only through a socket proxy (`DOCKER_HOST`), and you build the agent image yourself.
- The agent gets four tools: `workspace_list`, `workspace_read` (`read`), `workspace_write` and `workspace_exec` (`write-local`), through an execution service in the container. Files in `/workspace` survive restarts and resets. Commands run one at a time, and every process a command started is killed when it ends.
- Exec and read output is untrusted. After private connector data, a command needs approval with the exact command shown; a workspace private data was written to stays locked down (every command gated, list and read count as private) until the user unlocks it in the Computer section.
- An answer or run of an agent with its computer on gets 50 steps instead of 20.
- The Computer section in settings turns it on and off, shows its status, and has Restart, Reset (a fresh container, workspace kept), Delete workspace and Unlock.
- `workspace_show` (`read`, chat only) puts a PNG, JPEG, GIF, WebP or SVG from the workspace into the answer ([specs/2026-12-23-workspace-files.md](specs/2026-12-23-workspace-files.md)). The image is copied into Postgres (at most 10 MB, SVG 2 MB), so it stays after a Reset or a deleted workspace; the model gets back only its id and size.
- A **Files** dialog in the Computer section browses `/workspace` while the computer is running: images display, text shows as plain text, and any file downloads. File responses have fixed content types from an allowlist and can't run script.

### Agent browser

Specified in [specs/2026-12-23-agent-browser.md](specs/2026-12-23-agent-browser.md).

- Each agent has its own **browser**, on by default (turned on once for every agent; the owner can turn it off while screening is off): headful Chromium with a lasting profile in a second container of its own (`alfred-browser-<id>`, image `alfred-browser:latest`), on its own network from the same subnet pool, apart from the computer, so the shell can't reach its debugging connection or cookies. Sign-ins, tabs and cookies survive restarts.
- The agent browses with `browser_navigate` (http and https only), `browser_snapshot`, `browser_click`, `browser_type`, `browser_press` (named keys only) and `browser_tabs`, through Playwright over CDP. Pages are read as Playwright's AI snapshot with element refs; no screenshots or vision. Page content is untrusted, like `fetch_page`.
- A click, typing or key the agent declares consequential needs approval, with a card Alfred builds from the live page (URL, title, the element's role and name, the exact text). After private connector data, opening pages, typing and pressing Enter need approval too.
- **Takeover:** the Browser view (`#/a/<id>/browser`) shows the live picture through noVNC, proxied by the backend. On a touch screen, a **Keyboard** button opens the phone's keyboard while you have control, with a row of special keys (Esc, Tab, PgUp, PgDn, arrows, Backspace, Enter); PgUp and PgDn also sit in the browser bar while you have control. On a touch screen you can zoom and move the picture (pinch or −/+, Fit to go back); a tap is a click only while you have control, and drags and pinches never reach the page. **Take Control** waits for the agent's current browser call; while you hold control, the agent's browser calls fail at once with "the user has control" (no run pauses). Return Control (or 10 minutes without input, or leaving the Browser view for 30 seconds) hands it back, and the agent's next browser call re-inspects the page instead of acting.
- `browser_request_takeover` sends a push and puts an **Open browser** button in the chat. When a chat answer asked and you return control, Alfred posts "I've returned control of the browser." and the agent carries on.
- `browser_show_user` (chat only) puts the same button in an answer when you ask to see the browser, with no push and no takeover.
- An answer or run with the browser on gets 50 steps instead of 20.
- The Browser section in settings turns it on and off, shows its status, and has Restart and Delete profile.

### Voice input

Specified in [specs/2026-12-25-voice-input-in-chat.md](specs/2026-12-25-voice-input-in-chat.md).

- A mic button next to Send in the chat: tap to record, tap again (or reach 5:00) to send what you said as your message; X throws the recording away. English only; the audio is never stored.
- Speech-to-text models are `stt` lists per provider in `config/models.json`, with an optional price per minute: OpenAI's transcription models and ElevenLabs Scribe v3 (`ELEVENLABS_API_KEY`), offered only with the key set. Each agent picks one (or Off, the default) in Settings.
- `POST /api/agents/:id/transcribe` returns the text; the web app then sends it like typed text. Each transcription's cost shows as a **Voice** row on the Usage screen and doesn't count toward the task budget.

### Web app

Four screens, responsive for desktop and mobile:

1. **Agent list:** all agents, with a button to create one.
2. **Agent settings:** name, instructions, provider, model and level.
3. **Chat:** the agent's conversation. The active model and level show in the header of every agent view (Chat, Tasks, Memory, Browser, Settings) and are changed in Settings; an agent's views are reached by tabs on desktop and a view menu on the phone.
4. **Usage:** tokens and cost per agent, split into chat and each task, over today, 7 or 30 days.

### Running it

- Docker Compose with three services: backend, frontend and Postgres. `restart: unless-stopped`.
- Compose also has the Docker socket proxy (bound to `127.0.0.1:2375`) and build-only `agent-image` and `browser-image` services for the agent computers and browsers. The backend on the host is what's built and verified against agent networks; running the backend itself in Compose against them is a known gap.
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

The per-agent outbound domain allowlist, screenshots or vision in the browser, browser downloads and uploads, MCP, Redis/BullMQ, durable runs (beyond the approval pause), embeddings and semantic memory search, platform-wide or monthly budgets, quiet hours, authentication.

## Likely next step

Redis/BullMQ, once task runs need retries, queueing or recovery mid-step.
