# Agent browser with takeover

Each agent can have its own persistent browser: headful Chromium with a lasting profile, in a **second container** of its own (`alfred-browser-<id>`) on its own Docker network, apart from the agent's computer. The backend drives it with Playwright over CDP, through Playwright-MCP-style tools. You watch it live through noVNC, proxied by the backend, and can **Take Control** to log in or solve a CAPTCHA, then **Return Control**. A lease in the backend makes sure the agent and you never drive it at the same time.

The browser holds your logged-in sessions, and the agent's shell runs code from the internet freely. So the two live in separate containers on separate networks: nothing the shell runs has any path to the browser's debugging connection or its cookies. This changes ARCHITECTURE §3, which puts Chromium in the computer's container. Builds on [agent computers](2026-12-23-agent-computers.md).

## Outcome

**What you get:**

- A **Browser** section in an agent's settings to turn its browser on and off, and a **Browser** view (`#/a/<id>/browser`) with the live picture and **Take Control** / **Return Control**.
- The agent can browse:
  - open pages, read them as an accessibility tree with element refs, click, type, press keys, and manage tabs;
  - sign-ins, tabs and cookies survive restarts;
  - it can ask you to take over, with a push, and in chat it carries on by itself once you return control.
- Clicking or typing that the agent declares consequential (send, buy, post, delete, change settings) waits for your approval. The card shows the real page URL and the element, looked up by Alfred.

**How to verify:**

- Turn the browser on and ask "open example.com and tell me the heading". The Browser view shows the page while the agent works, and the answer names the heading.
- Take Control, type a search somewhere, and Return Control. The agent's next browser step starts with a fresh snapshot and a note that you had control.
- Log in to a site through takeover, Restart the browser, and ask the agent to open that site: you're still logged in.
- Ask the agent to submit a form. An approval card shows the URL, the button's name and the typed text, and nothing is submitted before you approve.
- From the agent's computer, `curl -m 5 http://<browser IP>:7001` and port 9222 time out.
- A page loaded in the agent's browser can't open a WebSocket to `127.0.0.1:9222`, `:5900` or `:5901`: every attempt fails.

## Key decisions

- **A separate browser container per agent** (diverges). It diverges from ARCHITECTURE §3 (Chromium inside the computer) on purpose.
  - **What's in it:** `alfred-browser-<id>` runs Chromium, Xvfb, Openbox, two x11vnc servers and a small relay, `browserd`. It has its own volume `alfred-browser-profile-<id>` and its own network `alfred-browser-<id>`.
  - **Why the shell can't reach it:** traffic between Docker bridge networks is blocked, and `ALFRED-EGRESS` drops traffic to 10/8, so the computer can't reach it.
  - **It works without a computer:** an agent can have a browser and no computer, or the other way round.
- **`browserd` is the only thing that listens** (new). It's the browser container's equivalent of execd, on port 7001 with a bearer token (`BROWSERD_TOKEN`).
  - **What it relays:** `GET /cdp` to Chromium's `127.0.0.1:9222`, `GET /vnc/view` and `GET /vnc/control` to the two x11vnc servers' Unix sockets, plus `GET /health`.
  - **Why a relay:** headful Chromium binds its debugging port to localhost only.
  - **Web pages can't reach CDP or VNC:** Chromium refuses debugging connections that carry an `Origin` header (no `--remote-allow-origins`), so pages in the browser can't use `127.0.0.1:9222`, and the VNC servers listen on Unix sockets only.
  - **No shell:** the container has no shell service and no agent commands run there, so the token in its environment has no local reader to worry about.
- **Subnets come from the same pool** (extends). A browser network takes the next free `10.213.N.0/24`. The existing egress rules and DNS bind cover it, so the host needs no new setup.
  - **How it's kept unique:** a unique constraint can't span two tables. One shared allocation function, behind a lock in the backend process, reads both `agent_computers` and `agent_browsers` and Docker's `alfred.agent` networks. It also retries when Docker refuses an overlapping network.
- **Playwright-MCP-style tools over `connectOverCDP`** (new).
  - **The tools:** `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_press` and `browser_tabs`, plus `browser_request_takeover`.
  - **How elements are named:** snapshots are Playwright's AI snapshot with `[ref=eN]` markers, and actions find elements with the `aria-ref=` locator, as Playwright MCP does. No clicking by screen coordinates, so every provider works.
  - **Dependency:** the backend adds `playwright-core`; no browsers are downloaded on the host.
- **Consequential by declaration, and cards from facts** (extends §5).
  - **The declaration:** `browser_click` and `browser_type` take `consequential: boolean`, which the description says to set for send, submit, buy, post, delete and settings changes. When it's set, the call is `consequential`.
  - **The card:** before pausing, the backend resolves the ref on the live page itself. The card shows the page URL and title, the element's role and accessible name, and for `type` the exact text. A ref that no longer resolves is refused without asking.
  - **The limit:** this is best effort, as ARCHITECTURE says. Clicks the agent doesn't declare run freely.
- **The lease lives in the backend's memory, and runs never wait for it** (new).
  - **Holders:** `none`, `agent` (only during a browser tool call), `user`.
  - **Take Control** waits for the agent's current call to end, then hands over.
  - **While you hold the lease,** browser tools return "The user has control of the browser" straight away. The agent can say so or ask you to finish, and no run pauses.
  - **On a restart** the lease is `none`.
  - Left out: the `awaiting_user` run state from ARCHITECTURE §2, because Alfred has no durable runs yet.
- **Two x11vnc servers instead of filtering VNC input** (new).
  - **How control is chosen:** you're connected to the view-only server unless you hold the lease. On every lease change the backend closes your connection, and the client reconnects to the other server.
  - **Why:** the backend never parses VNC messages to block input, and a client can't escalate.

## Goals

- Agents use websites that have no connector, with your sign-ins kept in the browser profile.
- You see what the agent does, and can step in.

## Non-goals

- Screenshots sent to the model, or any vision use. The agent reads the accessibility tree.
- Downloads into the workspace, uploads, file pickers, print, and browser extensions.
- A per-agent domain allowlist, or a list of the sites an agent may use.
- Treating logged-in pages as private connector data. Page content counts as untrusted only, like `fetch_page`, because private would make every navigation after the first page need approval. That leaves known gaps:
  - an injected page could get the agent to carry what it read on a signed-in site to another site, by navigating with it in the URL; the declared-consequential gate doesn't cover that;
  - with both a computer and a browser, signed-in page content can also leave through a free `workspace_exec`.
  - Use dedicated accounts for the agent's browser, as ARCHITECTURE advises.
- Recording sessions, or a timeline of browser actions beyond the activity rows.
- Audio, clipboard sharing in takeover, and window sizes other than the fixed one.

## Design

### The browser container (`browser/`)

- **Image:** `browser/Dockerfile`, Debian trixie-slim with `chromium`, `xvfb`, `openbox`, `x11vnc`, `tini` and Node for `browserd`. Built by `scripts/build-image.sh` too (a `browser-image` service in `agent/compose.yaml`) and tagged `alfred-browser:latest`.
- **Display:** Xvfb `:99` at 1280×800, with Openbox.
- **Chromium:** started with `--user-data-dir=/profile`, `--remote-debugging-port=9222` (localhost), `--no-first-run`, `--no-default-browser-check`, `--disable-dev-shm-usage`, `--restore-last-session` and `--hide-crash-restore-bubble`.
  - **Restarts:** the entrypoint restarts it if it exits, and passes SIGTERM on, so Chromium exits cleanly and the session (tabs and session cookies) is restored.
  - **The profile lock:** before starting, the entrypoint removes `/profile/Singleton*`, because a recreated container has a new hostname and Chromium would otherwise refuse a profile it thinks is "in use on another computer".
  - Under gVisor, without capabilities, Chromium's own sandbox can't start, so it runs with `--no-sandbox`, and gVisor plus the container are the sandbox. A renderer exploit would reach the browser user in a gVisor container holding only the profile.
- **VNC:** two x11vnc servers on **Unix sockets only** (`-rfbport 0 -unixsock`): `/run/vnc/view.sock` with `-viewonly`, and `/run/vnc/control.sock` interactive, both with `-shared -forever`.
  - **Why sockets:** x11vnc can accept WebSocket clients on a TCP port without checking their origin, so a web page in this Chromium could have connected to it and controlled the browser. Pages can't open Unix sockets.
  - **Permissions:** the socket folder is readable only by the container's user, which `browserd` runs as.
- **`browserd`:** a WebSocket relay only. Each route checks the bearer token, connects to its fixed upstream (Chromium's localhost CDP WebSocket, or a VNC server's Unix socket) and pipes bytes. It sends no files and runs no commands.
- **Container limits:** as the computer's (user 1000, no capabilities, `no-new-privileges`, `runsc`, the `resolv.conf` bind, `unless-stopped`), but 2 CPUs, 2 GB memory, 512 processes and `ShmSize` 1 GB. Volume `alfred-browser-profile-<id>` at `/profile`.

### Backend

- **State:** an `agent_browsers` table: `agentId`, `enabled`, `status` (`off`/`creating`/`running`/`stopped`/`error`), `error`, `subnet` (unique, from the shared pool), `token` and `containerId`.
  - The lifecycle reuses the computer manager's patterns in a `browser/manager.ts`: enable, disable, restart, a reset that keeps the profile, delete profile, boot start with retries, and removal on agent delete.
  - The API mirrors the computer's: `GET`/`POST /api/agents/:id/browser`.
- **Playwright:** one `Browser` per agent from `chromium.connectOverCDP('ws://<ip>:7001/cdp', { headers: { authorization } })`, kept open and reconnected on error.
  - **The current page:** tools work on the current page, the last one selected. A tab or popup that an action opens becomes current. After a takeover, the current page is the tab you left in front.
  - **Open tabs:** when more than one tab is open, results list them with their index, as Playwright MCP does.
- **Tools** (`browser/tools.ts`), offered when the browser is on, in chat and task runs:

| Tool | Does | Level |
|---|---|---|
| `browser_navigate {url}` | goes to an `http` or `https` URL (never `file:`, `chrome:` or `view-source:`, which would read the container's own files), waits for load, returns the snapshot | `read`; `consequential` after private data |
| `browser_snapshot {}` | the AI snapshot of the current page, at most 40,000 characters, with a note when it's cut | `read` |
| `browser_click {ref, consequential?}` | clicks, returns the new snapshot | `read`, or `consequential` when declared |
| `browser_type {ref, text, submit?, consequential?}` | fills, optionally presses Enter | `write-local`; `consequential` when declared or after private data |
| `browser_press {key, consequential?}` | a named key on the focused element: Enter, Tab, Escape, Backspace, Delete, the arrows, Home, End, PageUp, PageDown, Space, never a printable character (text goes through `browser_type`) | `read`; `consequential` when declared, or for Enter after private data |
| `browser_tabs {action: list\|select\|new\|close, index?}` | tab management | `read` |
| `browser_request_takeover {reason}` | sends a push "<agent> needs you in the browser: <reason>" deep-linking to the Browser view, at most once per answer or task run, and marks the request open until you take and return control | `read` |

- **Results:**
  - Every result with page content counts as untrusted web content, for the memory guard and the content wrapper.
  - Browser calls per agent run one at a time, so a chat answer and a task run take turns.
  - Each call takes the `agent` lease for its duration.
  - A call made while you hold the lease returns the "user has control" error.
- **Resuming chat after a requested takeover:** when a chat answer asked for takeover and you then Return Control, Alfred posts a user message "I've returned control of the browser." into the chat, which starts an answer, so the agent carries on by itself. A takeover you start yourself, or one a task run asked for, posts nothing; that task run continues at its next scheduled time.
- **After a takeover:** the next browser tool call doesn't act. It returns the current snapshot with "The user had control for N minutes; the page may have changed. Here is the page now; act on this." That's how the agent is made to re-inspect.
- **The lease** (`browser/lease.ts`): it's per agent and in memory.
  - **How the view learns of changes:** `GET /api/agents/:id/browser` includes `lease: { holder, since, expiresAt }`. The Browser view polls it every 2 s while open, and a VNC close with code 4000 makes it poll at once. There's no per-agent event stream to reuse.
  - **Take Control:** `POST /api/agents/:id/browser/lease {take: true}` waits for the agent's current call to end, at most 60 s, then grants `user`.
    - **If the wait runs out,** it answers 409 "The agent is still busy in the browser; try again", and the agent's call isn't interrupted.
    - **Once you have control,** any agent calls waiting in the queue get the "user has control" error.
  - **Return Control:** `{take: false}` returns it.
  - **Activity and timeout:** while you have control, the Browser view reports your pointer and key input with `POST …/browser/lease {activity: true}`, at most every 30 s. An idle noVNC client keeps sending update requests, so the bytes on the connection can't tell activity apart, and the backend doesn't parse VNC. After 10 minutes without activity, control returns by itself; from 9 minutes the view shows a warning.
- **The VNC proxy:** `GET /api/agents/:id/browser/vnc` upgrades to a WebSocket with `@fastify/websocket`, and connects to `browserd` `/vnc/view` or `/vnc/control` by the lease. On a lease change it closes the socket with code 4000 ("lease changed"). Vite gets `ws: true` for `/api` in both `server.proxy` and `preview.proxy` (`dev:auto` serves through `vite preview`).
- **Gating:**
  - The browser's `levelOf` raise sits next to `fetch_page` in `runner.ts`.
  - Its card follows the connector pattern ("cards from facts"): the backend resolves the ref on the live page and builds the summary and details itself. A ref that no longer resolves gets a refusal.
  - An approved call resolves the ref again before acting and fails if the element changed.
- **Steps:** the step cap is 50 when the browser or the computer is on (`maxStepsFor` in `runner.ts` takes both), otherwise 20.

### Frontend

- **Browser section in Settings:** on/off, status, Restart, Delete profile (with confirmation: "signs you out of every site in this browser"), and an Open link.
- **Browser view** `#/a/<id>/browser`:
  - **The picture:** the noVNC RFB client (`@novnc/novnc`) scaled to fit, view-only unless you hold the lease.
  - **Controls:** a bar with the holder ("Agent is browsing", "Idle", "You have control") and Take Control / Return Control. In the last minute a countdown warns that control is about to return.
  - **Reconnects:** on close code 4000 it reconnects at once.
  - **Mobile:** it works on mobile, with touch mapped to clicks by noVNC.
- **In chat:** browser calls show activity rows ("Opened example.com", "Clicked Submit", "Typed into Search"). A consequential call gets the usual approval card.

### Docs

- **ARCHITECTURE §3:** the browser moves to its own container, with the reason.
- **ARCHITECTURE §4:** the lease is in memory, and tools return "user has control" rather than pausing runs.
- **ARCHITECTURE §5:** the browser's levels.
- **MVP:** a Browser section; "the browser and takeover" leaves the out-of-scope list.
- **README:** the second image.

## Alternatives considered

- **Chromium in the computer's container, as a separate user, with CDP over a pipe** (as ARCHITECTURE has it). Rejected: the separation rests on Unix permissions inside one container that also runs internet code. The token was already found readable through `/proc` once.
- **Screenshot-and-coordinates tools (computer use).** They need a vision model, are provider-specific and more expensive per step. The accessibility tree works everywhere.
- **Pausing the run while the user holds control.** It needs the durable `awaiting_user` state that Alfred doesn't have yet. Returning an error is honest, and the agent can ask.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Multi-agent: the lead plus 2 chunks.** First, a Sonnet 5.5 subagent builds the browser container (`browser/Dockerfile`, entrypoint, `browserd` and its tests, the compose and script additions) against the `browserd` contract above.
- **In parallel, the lead (Opus 5.5)** builds the backend: the table and migration, the manager, lease, tools and gating, and the VNC proxy. It settles the API and lease-event shapes first.
- **Then a Sonnet 5.5 subagent** builds the frontend (Settings section and Browser view with noVNC) against those shapes.
- **The lead** runs the live test after you rebuild the images: browsing, takeover, the approval card, persistence, and the isolation curls from the computer.
