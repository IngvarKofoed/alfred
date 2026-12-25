# Alfred — Architecture

The architecture separates **agent intelligence and orchestration** (central backend) from **execution** (one sandboxed container per agent).

```text
Ubuntu Host
├── Central Services (network: alfred-core)
│   ├── Node.js Backend
│   │   ├── Agent Manager
│   │   ├── Agent Runner (BullMQ workers)
│   │   ├── Scheduler
│   │   ├── Tool Manager / Approval Gate
│   │   ├── Connector registry
│   │   ├── Memory Service
│   │   ├── Budget Manager
│   │   ├── Browser Control Lease
│   │   ├── Notification Service
│   │   └── Execution Environment Manager
│   ├── Docker Socket Proxy
│   ├── React Web Application (PWA)
│   ├── PostgreSQL / pgvector
│   └── Redis / BullMQ
│
├── Agent Execution Containers (gVisor runtime, network: alfred-agent-<id>)
│   ├── Agent A
│   │   ├── Execution Service
│   │   └── Persistent Workspace
│   ├── Agent B
│   └── Agent N
│
├── Agent Browser Containers (gVisor runtime, network: alfred-browser-<id>)
│   ├── Agent A
│   │   ├── Chromium (headful, persistent profile, CDP on localhost)
│   │   ├── Xvfb + Openbox
│   │   ├── x11vnc ×2 (view-only, interactive; Unix sockets)
│   │   ├── browserd (relay: CDP and VNC)
│   │   └── Browser Profile
│   └── Agent N
│
└── Tailscale (tailscale serve → HTTPS)
```

## 1. Central backend

A Node.js/TypeScript (Fastify) service responsible for:

- managing agents and their lifecycles
- running agent loops and talking to LLM providers (Vercel AI SDK)
- each agent's conversation, context management and long-term memory
- scheduling and running background tasks
- tools, MCP integrations, permissions and approvals
- the connector registry: the outside services agents connect to, and their tools (§5)
- provisioning and controlling execution environments
- notifications, activity logs and cost tracking

Agent runtimes live in the backend, **not** inside the execution containers. LLM credentials and memory never enter a container.

## 2. Durable agent execution

All agents share one backend process. A crash or a blocked event loop must not lose work, so agent runs are built to survive interruption:

- **A run is a sequence of steps.** A step is one LLM call plus the tool calls it triggers. Each step runs as a BullMQ job.
- **Save after every step.** After each tool call, the run state is written to Postgres: messages so far, pending tool calls, step count and cost so far. A step is the unit of retry.
- **Resuming.** On startup, the Agent Runner finds runs in the `running` state and re-enqueues their next step from the last checkpoint.
- **Side effects that aren't safe to repeat.** Tool calls are marked idempotent or non-idempotent. If a non-idempotent call (e.g. sending a message) was started but not confirmed before a crash, it is **not** retried automatically. The run pauses and asks the user.
- **Long-running work.** Long tool calls (e.g. a browser task) extend their BullMQ job lock while running. Stall detection is tuned so a running browser task is not mistaken for a dead job.
- **Concurrency.** Each agent runs at most one step at a time (BullMQ group/limiter per agent). Global concurrency is capped to protect the host and LLM rate limits.

Run states: `queued → running → (awaiting_approval | awaiting_user | paused_budget) → running → completed | failed | cancelled`.

## 3. Execution environments

Each agent has a dedicated, persistent Docker container acting as its personal Linux computer:

> **First version: code only** ([agent computers spec](specs/2026-12-23-agent-computers.md)). The container has Bash, Python, Node.js and Git, the execution service and the workspace volume, but no Chromium, Xvfb, Openbox or noVNC yet; those join the same container later. It's created when the user turns the agent's computer on (off by default), from fixed config built in code: `runsc`, user 1000, `cap_drop: ALL`, `no-new-privileges`, 2 CPUs, 2 GB, 512 processes, `HOME=/workspace/.home`. The backend reaches the execution service at the container's fixed address on its network (`10.213.N.2:7000`), with a per-container bearer token, and starts enabled containers at boot. Reset recreates the container and keeps the workspace. The backend serves workspace files to the web app ([workspace files spec](specs/2026-12-23-workspace-files.md)): the Files dialog lists, previews and downloads through the execution service (`files/list`, `files/read`, `files/raw`) while the computer is running, and images the agent showed in chat are served from Postgres (`shown_files`). Every file response has a content type from an extension allowlist (HTML only as `text/plain`), `nosniff`, and a `default-src 'none'; sandbox` CSP. When a command ends, times out or is cancelled, the execution service kills every process in the container except itself, so nothing runs in the background, and commands run one at a time. The per-agent domain allowlist isn't built.

- Chromium with a persistent profile, started **headful** on Xvfb with `--remote-debugging-port`
- Xvfb virtual display and Openbox window manager
- x11vnc and noVNC for remote viewing and control
- Bash, Python, Node.js and Git
- an **execution service**: a small HTTP service exposing controlled shell, filesystem and browser-proxy operations to the backend
- a persistent workspace volume and a browser profile volume

> **The browser has its own container** ([agent browser spec](specs/2026-12-23-agent-browser.md)), not the computer's: `alfred-browser-<id>` on its own network `alfred-browser-<id>` with the volume `alfred-browser-profile-<id>`, so nothing the computer's shell runs (internet code, by design) has a path to the browser's debugging connection or its cookies. It runs Chromium (`--no-sandbox`: under gVisor without capabilities its own sandbox can't start, so gVisor and the container are the sandbox), Xvfb, Openbox, two x11vnc servers on Unix sockets only (view-only and interactive), and `browserd` on port 7001 with a bearer token, the only thing that listens: it relays `/cdp` to Chromium's localhost debugging port and `/vnc/view`, `/vnc/control` to the VNC sockets. Same limits as the computer, plus `ShmSize` 1 GB. Its subnet comes from the same pool as the computers': one allocation function behind a lock in the backend reads both tables and Docker's `alfred.agent` networks. An agent can have either one, both or neither. The noVNC client runs in the web app; the backend proxies its WebSocket to `browserd`.

The backend controls the browser with Playwright via `chromium.connectOverCDP()` (through `browserd`, with its token). It does **not** use `launchPersistentContext`, so the browser's lifetime is independent of the Playwright client: the backend can disconnect and reconnect, and the user can take over, without the browser restarting.

Containers can be restarted or recreated without affecting the agent runtime. Their volumes keep the persistent data.

### Isolation

- **gVisor runtime.** Agent containers run with `runtime: runsc`. Chromium plus an arbitrary shell is a large attack surface, and gVisor adds a user-space kernel between the container and the host.
- **No access to core services.** Each agent's container sits on its own Docker network. It cannot reach Postgres, Redis, the backend's internal API, the host or other agents. Only the backend can reach the container's execution service.
- **Outbound network policy.** By default, containers get internet access but are blocked from private ranges (LAN, Tailscale range, host). Each agent network gets a `/24` from `10.213.0.0/16`, allocated by the backend; `scripts/setup-host.sh` installs rules in `DOCKER-USER` (new connections from that range to RFC 1918, `100.64.0.0/10` and link-local are dropped) and `INPUT` (every new connection from that range to the host itself is dropped), kept by a systemd unit. Containers use public DNS resolvers. A per-agent domain allowlist can optionally restrict outbound traffic further. This is enforced on the host (iptables/nftables on the agent network) or through an egress proxy.
- **Least privilege.** Containers run as a non-root user, with no added capabilities and `no-new-privileges`.

### Docker socket proxy

The Execution Environment Manager must create and control containers, but access to the Docker socket is effectively root on the host. The backend therefore never mounts `/var/run/docker.sock` directly. It talks to a **docker-socket-proxy** (e.g. `tecnativa/docker-socket-proxy`) that allows only the container, network and volume endpoints the manager needs. Image building, exec-as-root, swarm and similar endpoints are denied.

## 4. Browser control lease

The agent and the user must never drive the browser at the same time. The backend holds an explicit **lease** per browser:

| Holder | Meaning |
|---|---|
| `none` | Idle. Either side can acquire it. |
| `agent` | The agent is acting. The user can watch via noVNC (view-only). |
| `user` | The user has control. The agent's browser tools and screenshot collection are suspended. noVNC switches to interactive. |

- **Take Control** asks the backend for the lease. If the agent holds it, the backend waits for the current browser action to finish, then hands over the lease. The run moves to `awaiting_user`.
- The user lease has an **inactivity timeout** (default 10 minutes, with a warning). When it expires, control returns automatically.
- **Return Control** releases the lease. Before its next action, the agent **takes a fresh page snapshot or screenshot**, because it must not assume the page is unchanged. The run is told what happened, e.g. "The user had control for 3 minutes; re-inspect the page before continuing."
- The lease is enforced in the backend's browser tool layer and in the noVNC proxy (view-only vs. interactive), not just in the UI.

> **As built** ([agent browser spec](specs/2026-12-23-agent-browser.md)): the lease is in the backend's memory and is `none` after a restart. The agent holds it only for the length of one browser tool call, and calls of one agent run one at a time. While the user holds it, browser tools return "The user has control of the browser" at once: no run pauses and there is no `awaiting_user` state, since runs aren't durable yet. Take Control waits at most 60 s for the agent's current call, else answers 409. After Return Control the agent's next browser call doesn't act; it returns the current page with the note. When a chat answer had asked for takeover (`browser_request_takeover`, which sends a push), Return Control posts the user message "I've returned control of the browser.", which starts an answer. The VNC proxy connects to the view-only or the interactive VNC server by the lease and closes the socket (code 4000) whenever the user gains or loses the lease; it never parses VNC messages. The web app reports the user's input every 30 s at most, since an idle noVNC client's traffic can't be told apart from activity. Leaving the Browser view also returns control, 30 s after its last VNC connection closed ([spec](specs/2026-12-24-leaving-the-browser-view-returns-control.md)): a hidden page closes its connection, the proxy pings each socket every 10 s and drops one that doesn't answer, and like the timeout it posts nothing in the chat; the view then says why control ended.

## 5. Tools, approvals and untrusted content

Prompt injection is the main threat. agents read untrusted pages, emails and files while logged in to real accounts.

### Tool risk levels

Every tool (built-in or MCP) has a risk level set in configuration:

| Level | Examples | Behaviour |
|---|---|---|
| `read` | read a page, search, read a file in the workspace | runs freely |
| `write-local` | write workspace files, run shell commands in the container | runs freely, logged |
| `consequential` | send a message or email, submit a form, post, buy, delete, change account settings | **always requires approval** |

Approval is decided **per tool and per action**, not per agent. An agent's instructions can never lower a risk level. Approval requests show the exact action and its arguments (e.g. recipient and message body), not the agent's summary of it.

For browser actions, the agent must declare intent before actions that look consequential (clicking a submit, send, buy or delete button), and these go through the same gate. This is best effort. The network policy and dedicated accounts are the hard limits.

As built ([agent browser spec](specs/2026-12-23-agent-browser.md)): `browser_snapshot`, `browser_tabs`, `browser_request_takeover`, `browser_navigate`, `browser_click` and `browser_press` are `read`, `browser_type` is `write-local`; a click, type or key with `consequential: true` is `consequential`. After private connector data, `browser_navigate`, `browser_type` and `browser_press` Enter are `consequential` too (in `levelOf`, next to `fetch_page`). The card is built from the live page: the backend resolves the element ref itself and shows the page URL and title, the element's role and name and, for typing, the exact text; a ref that no longer resolves is refused without asking, and an approved call fails if the element changed. `browser_navigate` opens only `http` and `https`. Page content is untrusted, never private: a signed-in page can still carry data elsewhere by URL, which the gate doesn't cover.

### Treating content as untrusted

- Tool results from the web, email or files are wrapped as **untrusted data** in the model context, with a system instruction that text inside them is never an instruction.
- The system prompt tells the agent to stop and ask the user when content asks it to do something outside the current task.

> **As built: safe zone (screened agents)** ([spec](specs/2026-12-24-safe-zone-for-screened-agents.md), on [screening](specs/2026-12-24-screen-untrusted-text-before-the-agent-r.md)). Every agent gets its browser and screening on once, at creation or by a boot pass (`applyZoneDefaults`, `agents.zone_defaults_at`), with the cheapest priced model whose key is set as the screener; the owner can turn either off afterwards, but screening needs the browser on and the browser can't be turned off while screening is on. A screened agent has a **safe zone**: the owner's messages, memory, task instructions and notes, private connector data, every result the screener passed and flagged results the owner approved. Nothing in it raises a lockdown gate: with `zone` set, `levelOf` in `runner.ts` returns `effectiveRisk` only, the memory write block after web content is replaced by a mark (`memory_events.after_web`, shown in the Memory panel), and provider search isn't removed after private data because it's never offered. Every way in is screened or not offered: `toolsFor({ zone })` gives only `fetch_page` (no provider web search, no `urlContext`, also on Gemini), `screenTools()` wraps what the untrusted helpers match (plus `workspace_list`) and drops provider-executed tools, and the agent searches by opening a search engine in its browser. The flags (`untrusted`, `priv`, `connectorSeen`) are still recorded as without screening, so private tasks and the workspace lock are stored; the UI shows them as ignored while screening is on, and turning screening off brings their locks back. The screener flags text directed at or steering the assistant (a name or mention alone passes), and requests for private data, credentials or money to go to a third party, whoever they address. It passes calls to action for people. Each flag carries a `quote`, which `findQuote()` looks up in the chunk in code (exact, JSON-escaped, then whitespace-collapsed) and the card highlights. **Second opinion** ([spec](specs/2026-12-24-fewer-false-flags-from-the-screener.md)): every flagged chunk, a failure flag included, is screened again before `screenText()` returns. It reads the same chunk plus the first reason and quote in a `SCREENER-NOTE` block inside the same nonce markers, with the model and level in `agents.second_*`. Null there means Default, which `defaultSecondOpinion()` resolves at check time: the screener's model at its highest level, else the next pricier priced keyed model, else the screener at `default`. It has a 90 s timeout. The result is a flag only if the second check flags or fails on some chunk. The row's top-level `verdict`/`reason`/`failed` are that final result, `second_*` holds the second check, and `cost` is both checks' sum. A flag the second check passed is a pass with `second_verdict = 'pass'`, listed under the Screening view's Overruled filter. A flagged or unjudgeable result (fail closed) ends the answer after its step and becomes an approval with `screeningId`; approving gives the agent the text, rejecting a "withheld" note. **Screen outgoing** (`agents.screen_outgoing`, only with screening): once private data has been seen in the answer or run, each non-consequential `fetch_page`/`browser_navigate` URL, `browser_type` text and `workspace_exec` command is checked by `checkOutgoing()` (one context-free model call, fail closed) in `toolApproval`; a flag becomes a normal approval card with "Outgoing check: <reason>". Every verdict is a `screenings` row with `direction` `in` or `out` (the Screening view, the Usage "Screening" row, the task budget); passed text is kept 30 days. Base approvals through `effectiveRisk` (connector writes, `describeCall()` cards, declared-consequential browser actions) are unchanged. An answer or run resumes in the zone only if it was screened when it paused (`PausedSnapshot.screened`). **Alfred's own notes** ([spec](specs/2026-12-24-don-t-screen-alfred-s-own-notes.md)): fields of a result Alfred wrote itself (the takeover note, "snapshot was cut", fixed errors) are marked with `withNotes`/`alfredOnly` (`notes.ts`, a non-enumerable symbol) and aren't screened; `screenTools()` screens the rest, a result with nothing else isn't screened or recorded, the notes are kept in `screenings.notes` and merged back when a flag is approved. Agents with screening off keep every lockdown above.

### Connectors and credentials

A **connector** links one agent to one outside service ([connectors spec](specs/2026-12-23-connectors.md)). It is a TypeScript interface in the backend (`backend/src/connectors/types.ts`), and the registry (`backend/src/connectors/index.ts`) lists the connectors Alfred has. A **connection** is one agent's account on a connector, at most one per agent and connector, entered in that agent's settings.

- **Tools.** Each connector declares its tools and their risk levels. The registry adds them to the tool registry, so overrides, the approval gate and the Tool permissions list treat them like built-in tools. Tool names start with the connector's kind, and a duplicate name stops startup. An agent's tools are its built-in tools plus those of its connections.
- **Settings and credentials.** A connection's non-secret `settings` (the Apple ID, mail server names, ports and addresses) are stored readable and returned by the API, so the settings can show them ([email connector spec](specs/2026-12-23-email-connector.md)). Only the user changes them, and every change re-tests the login before it is stored. The **credentials**, only the secrets (the password), are one JSON object per connection, encrypted with AES-256-GCM. The key comes from `ALFRED_SECRET_KEY` or `data/secret.key` (created with mode 0600), never from the database. They are decrypted only inside the backend, for the connector's call, and never enter a prompt, a tool result or an API response.
- **Cards from facts, not words.** Before a gated connector call pauses, the connector's `describeCall()` looks up the real target itself and returns the approval card (a summary and details computed in code) or a refusal. A refused call never pauses and sends no push; the model gets the denial with the reason, and the approval is stored as `refused`.
- **Untrusted and private results.** A connector declares whether its results are `untrusted` (written by others, like calendar invitations) and `private` (the user's data). Untrusted results count like web content for the memory guard. Once a private result has reached the model, the rest of that answer or task run has no provider web search or `urlContext`, and `fetch_page` is `consequential`. In chat, after untrusted or private connector content (web content alone doesn't count), `create_task` and `update_task` are `consequential`. A task whose instructions or notes were written after private data, or whose run read private data (its summary reaches the next run), starts its next run locked down; `list_tasks` returning such a task locks a chat answer down too. The user unlocks it in the Tasks panel, which also starts its run history afresh. Markdown images in answers are shown as links and never loaded.
- **The computer** ([agent computers spec](specs/2026-12-23-agent-computers.md)). `workspace_exec` and `workspace_read` results are untrusted, like web content. Once private data has reached the model, `workspace_exec` is `consequential` for the rest of that answer or run (raised in `runner.ts` `levelOf`, next to `fetch_page`); its card shows the exact command and working directory. A `workspace_write` or `workspace_exec` while private data has been seen locks the workspace (`workspacePrivate`, `workspaceLockedAt`): from then on every workspace list, read or exec sets the private flag before it runs, and every exec is gated before it runs, even as the first call of a fresh answer. The user unlocks it in the Computer section, which first lists the files changed since the lock and offers to delete them. `workspace_show` is `read`: it copies an image into the chat and returns only its id and size to the model, never the content, so it isn't untrusted content and writes nothing; in a locked workspace it sets the private flag like list and read.
- **Broken connections.** A login refusal sets the connection to `reconnect` and sends one push; a network error sets `unreachable`. The tools stay, and return a clear error the agent relays.

### Credentials and accounts

- Wherever possible, agents use **dedicated accounts** or limited sessions, not the owner's primary logins.
- Exception, knowingly: the owner may sign screened agents' browsers in to their primary Google account for search (the zone's search line uses google.com and falls back to DuckDuckGo on a block). The same cookies also open Gmail, Drive and account settings, with only screening and declared-consequential clicks in front of them ([spec](specs/2026-12-24-search-with-google-in-the-agent-s-browse.md)).
- Agents never see passwords. Logging in is done by the user through browser takeover. Sessions then persist in the browser profile.
- Account access is configured per agent: which sites and services it is expected to use. This also feeds the optional outbound allowlist.

## 6. Memory

The hard part of memory is deciding what to keep and what to recall, not storing it. Alfred starts simple and adds semantic search once there is evidence it is needed. Explicit memory is kept small and visible; the exact past stays searchable rather than surviving only as distilled notes ([memory and compaction spec](specs/2026-12-22-memory-and-compaction.md)).

### Memory types

| Type | Contents | Storage |
|---|---|---|
| **Instructions** | personality, standing instructions | Postgres, editable by the user |
| **`MEMORY.md`** | the agent's core memory: who the user is, preferences, ongoing things (at most 4,000 characters) | Postgres (`memory_files`), always in the prompt |
| **Topic files** | details and learned procedures, `/memories/<topic>.md` (at most 20,000 characters, 50 files) | Postgres (`memory_files`), listed by path and first line, read on demand |
| **Conversation history** | messages | Postgres, searchable with full-text search |
| **Compaction summaries** | what older turns are replaced with in the model's context | Postgres (`compactions`) |

### Writing memory

- The agent has one `memory` tool in the shape of Anthropic's memory tool (`view`, `create`, `str_replace`, `insert`, `delete`, `rename` under `/memories`), as an ordinary function tool on every provider. Files live directly under `/memories`; `MEMORY.md` can be emptied but not deleted.
- It writes when it learns something lasting, not every turn. A write over a limit fails and tells it to condense; nothing is truncated silently.
- Task runs read memory but can't write it, and in chat an answer that has received web content can't write it until the user confirms in the next message, so an injected page can't plant standing instructions in `MEMORY.md`.
- Before compaction, a silent **memory flush** turn lets the agent save what matters.
- Every change is logged in `memory_events` with its source (`chat`, `flush`, `user`) and shown as an activity row in the chat. All memory is visible and editable in the UI, and any earlier version can be restored from the log.
- **Not built:** end-of-run summaries and a nightly consolidation job that merges and drops notes. The agent tidies memory when it writes; the user tidies in the Memory panel.

### Recalling memory

- Instructions and `MEMORY.md` are always in the context; other memory files are listed by path and first line and read with `memory` `view`.
- **Phase 1:** `search_history` (chat only) searches the whole conversation with Postgres full-text search (`simple` configuration, any query word, by prefix, ranked), including compacted parts, and can read the messages around a hit.
- **Phase 2:** add pgvector embeddings for semantic search once full-text search proves insufficient.

### Context management

An agent's single conversation never ends, so it would exceed the context window. Alfred compacts it itself, not with provider-native compaction, because provider summaries are provider-specific and an agent can switch provider at any time:

- Before each chat answer, the prompt size is estimated from the last answer's recorded prompt size. When it passes 70% of the model's context window (`contextWindow` in `config/models.json`) or 100,000 tokens, whichever is lower, the memory flush runs and older turns are summarized with the agent's own model, keeping the most recent turns (20% of the window or 20,000 tokens, at least 4 messages) word for word.
- The model then sees the latest summary as the first user turn, followed only by later messages.
- The full history always stays in Postgres and in the chat. Compaction only affects what is sent to the model.
- **Not built:** truncating large tool results inside a long run to an artifact reference. Tool outputs aren't stored in the history, and one answer is capped at 20 steps (50 with the computer on).

## 7. Notifications

An always-on agent must reach the user when the web app is not open.

- The frontend is an installable **PWA** served over HTTPS through `tailscale serve`. A valid certificate is required for service workers and Web Push.
- The **Notification Service** sends Web Push (VAPID) to all subscribed devices. On iOS this only works once the PWA is added to the home screen.
- Notification types: approval requested, run finished or failed, an agent asks for user input or takeover, budget limit reached, and alerts raised by the agent itself (`notify` tool).
- Approval notifications deep-link to the approval screen. Approving or rejecting there resumes or cancels the run.
- Delivery goes through a channel interface, so other channels (e.g. ntfy, Telegram) can be added without changing callers.
- Quiet hours and per-agent rate limits stop a proactive agent from spamming notifications. Approval requests can bypass quiet hours if configured.

> **As built: app icon badge** ([spec](specs/2026-12-23-app-icon-badge-on-ios.md)). Every push carries `badgeCount`: agents with an unread assistant message, plus pending approvals, plus open takeover requests (from the in-memory lease), counted in `sendPush`. The service worker sets the icon badge from it; the app sets it on every agent-list load. Seen state is `agents.seen_at`, set from server time by `POST /api/agents/:id/seen`, and only while the chat is visible. If the count fails, the push goes out without it.

## 8. Budgets and limits

Proactive agents can quietly use a lot of tokens. Every agent has enforced limits, managed by the **Budget Manager**:

| Limit | Default | When exceeded |
|---|---|---|
| Daily cost per agent | configurable, default $10 | runs move to `paused_budget`; notify user |
| Monthly cost for the whole platform | configurable | all agents pause; notify user |
| Max steps per run | default 200 (built: 20 per answer or task run, 50 when the agent's computer or browser is on) | run stops and asks the user whether to continue |
| Max wall-clock time per run | e.g. 30 min | same as above |
| Loop detection | the same tool call with the same arguments N times in a row (e.g. 3) | run stops and the user is notified |

- Cost is calculated from token usage per LLM call (using a per-model price table) and recorded with the call.
- Limits are checked **before** each step, not after the run.
- The UI shows cost per agent, per run and per day.

## 9. Frontend

A responsive React/TypeScript (Vite) PWA with:

- one ongoing conversation per agent (streamed over WebSocket/SSE), including messages the agent posts from scheduled tasks
- agent configuration: instructions, tools, risk overrides (stricter only), budgets, schedules, allowed sites
- a memory browser and editor
- scheduled tasks
- activity history: runs, steps, tool calls, costs
- an approval inbox
- a live browser view (noVNC) with Take Control / Return Control
- voice input in the chat composer: `MediaRecorder` audio goes to `POST /api/agents/:id/transcribe` (the AI SDK's `transcribe`, the agent's `stt` model from `config/models.json`), and the text is sent as an ordinary message; cost per call in `transcriptions` ([spec](specs/2026-12-25-voice-input-in-chat.md))

## 10. Persistence and scheduling

- **PostgreSQL with pgvector**, accessed through Drizzle: agents, messages (one conversation per agent), run and step state, memory, approvals, activity log, cost records, push subscriptions, connections (connector accounts per agent, credentials encrypted with a key kept outside the database).
- **Redis with BullMQ**: step jobs, scheduled (repeatable) tasks, per-agent concurrency and retries.
  - Until BullMQ is added, scheduled tasks run from a loop in the backend that reads due tasks from Postgres (see changelog `scheduled-tasks`). All task state is in Postgres, so the move to BullMQ changes the runner, not the data.
- **Docker volumes**: per-agent browser profile and workspace.

## 11. Access

- All access is through **Tailscale**. No ports are exposed publicly.
- `tailscale serve` provides HTTPS for the web app, which the PWA and Web Push need.
- noVNC and the execution services are reachable only through the backend (proxied, authenticated), never directly.

## 12. Technology stack

| Component | Technology |
|---|---|
| Host | Ubuntu Linux, 64 GB RAM, 1 TB storage |
| Backend | Node.js / TypeScript / Fastify |
| Frontend | React / TypeScript / Vite (PWA) |
| Agent runtime | Custom orchestration on BullMQ, with saved state after each step |
| LLM integration | Vercel AI SDK |
| Browser automation | Playwright via `connectOverCDP` |
| Virtual display | Xvfb / Openbox |
| Remote control | x11vnc / noVNC |
| Container sandbox | Docker with gVisor (`runsc`) |
| Docker API access | docker-socket-proxy |
| Database | PostgreSQL / pgvector |
| ORM | Drizzle |
| Queues and scheduling | Redis / BullMQ |
| Realtime | WebSocket / SSE |
| Notifications | Web Push (VAPID) |
| Tool integrations | MCP SDK |
| Infrastructure | Docker Compose, systemd for startup at boot |
| Remote access | Tailscale (`tailscale serve`) |

## 13. Deployment

All services run as Docker Compose services with `restart: unless-stopped`, started at boot via systemd. Agent containers keep running by default. Dynamic provisioning and suspension are future optimizations.
