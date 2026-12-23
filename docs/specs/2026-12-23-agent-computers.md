# Agent computers (execution containers, code only)

Each agent can have its own **computer**: a persistent, sandboxed Linux container with a workspace where it writes files and runs code (bash, Python, Node, git). The agent uses it through four tools. It can then write a script for a task, run it, fix it and keep it for the next run. The container runs under gVisor on its own Docker network, can reach the internet but not the LAN, the tailnet or the host, and holds no secrets. The backend reaches Docker only through a socket proxy. This is ARCHITECTURE.md §3 without the browser: Chromium, Xvfb, noVNC and takeover come later, in the same container.

This brings "execution containers" from the MVP's out-of-scope list into scope, so `docs/MVP.md` changes with it.

## Outcome

**What you get:**

- **A Computer section in each agent's settings.**
  - **Turning it on:** Alfred creates that agent's container. The section shows its status (creating, running, stopped, error) with **Restart**, **Reset** (a fresh container, workspace kept) and **Delete workspace**.
  - **Off by default:** the agent gets no computer tools until you turn it on.
- **Code for tasks.** Ask "write a script that checks the price of X every morning and tell me when it drops below 500". The agent writes `price.py` in its workspace, runs it, fixes errors, and creates a task whose runs call `python price.py`. The script, its data and its history stay in the workspace between runs and restarts.
- **Visible work.** Every command and file write is an activity row in the chat ("Ran: python price.py — exit 0", "Wrote: price.py"). Long output is cut, with a note.
- **A real sandbox.**
  - The container runs as a non-root user under gVisor, with no added capabilities.
  - It has a CPU, memory and process cap.
  - It sits on its own network. It can't reach other agents, Postgres, the backend's API, your LAN, your tailnet or the host.
  - It holds no API keys, connector passwords or memory.
- **Private data can't leave through the computer.** Once an answer or run has read private connector data (calendar, mail), a command needs your approval with the exact command shown, for the rest of that answer. A workspace that private data was written to stays locked down until you unlock it, like a task.

**How to verify:**

- **Setup:** run the host setup script once (installs Docker and gVisor, and adds the egress rules), then start the socket proxy. Turn on the computer for an agent. The status goes from creating to running.
- **Code and persistence:**
  - Ask the agent to write and run a Python script that prints the date. Activity rows show the write and the run, and the answer quotes the output.
  - Restart the backend, then ask it to run the script again. It's still there.
- **Isolation:** ask the agent to run each of these:
  - `curl -m 5 http://<your LAN router IP>`, `curl -k -m 5 https://<the host's tailnet IP>:5173/api/agents` and `curl -m 5 http://<the container's own gateway, 10.213.x.1>:5173`: all fail.
  - `curl -m 5 https://example.com`: works.
  - `id`: a non-root user.
  - `dmesg`: shows gVisor.
  - `env`: no Alfred secrets.
- **Lockdown:** with the calendar connected, ask "what's on my calendar today? then run `echo hi`". The command shows an approval card with the exact command.
- **Reset and delete:**
  - **Reset:** the container is recreated and the workspace files survive.
  - **Delete workspace:** after confirming, the files are gone.
  - **Deleting the agent** removes its container, network and volume.

## Key decisions

- **Docker with gVisor and a socket proxy, as ARCHITECTURE §3 describes** (reuses the architecture).
  - **Host install:** Docker Engine and gVisor (`runsc`) aren't installed on this host yet. A setup script installs them, registers `runsc` as a Docker runtime and adds the egress rules. You run it once with sudo.
  - **Rejected:** rootless Podman (it departs from the architecture's Docker, Compose and socket proxy), and bubblewrap on the host (no gVisor, weak per-agent network control, replaced when the browser comes).
- **The backend never touches the Docker socket.**
  - It talks to `tecnativa/docker-socket-proxy`, which allows only the containers, networks, volumes and images (read) endpoints. Exec, build, swarm, secrets, plugins and system endpoints are denied.
  - **In dev:** the proxy runs as a service in `agent/compose.yaml`, bound to `127.0.0.1:2375`, and the backend uses `DOCKER_HOST=tcp://127.0.0.1:2375` with `dockerode`.
  - **Image builds** need the raw socket, so the agent image is built by you (`docker compose build agent-image`), not by the backend. The backend checks that the image exists and says so in settings when it doesn't.
  - **Known gap:** the proxy filters endpoints, not request bodies. A compromised backend could ask for a privileged container. The backend builds the container config in code only, from fixed values.
- **One persistent container per agent, created when you turn it on** (new).
  - **Names:** container `alfred-agent-<id>`, network `alfred-agent-<id>`, volume `alfred-workspace-<id>` at `/workspace`.
  - **Container settings:**
    - `runtime: runsc`, user 1000, `cap_drop: ALL`, `no-new-privileges`
    - 2 CPUs, 2 GB memory, 512 processes: enough for scripts and small builds, with several agents side by side on this 16-core, 64 GB host
    - `restart: unless-stopped`
  - **The root filesystem is disposable:** Reset recreates the container from the image. Everything meant to last goes in `/workspace`, including `HOME=/workspace/.home`, so `pip install --user` and `npm` caches survive a reset.
  - **The backend starts** stopped containers of enabled agents at boot.
- **Commands run through a small execution service inside the container, not `docker exec`** (as ARCHITECTURE §3 says).
  - **What it is:** a Node HTTP server (`agent/execd/`) on port 7000. It runs commands as the container's user, and reads, writes and lists files under `/workspace`.
  - **Who can call it:** every request needs a per-container random token. The token is passed as an env var at creation and stored by the backend.
  - **How the backend reaches it:** at the container's address on its agent network (in dev, the host reaches Docker bridge addresses directly). The socket proxy denies exec, so this is the only way in.
- **Egress: internet yes, private ranges no** (new).
  - **The addresses:** each agent network gets a subnet from `10.213.0.0/16`, allocated by the backend.
  - **The rules, in two chains:**
    - **`DOCKER-USER`** (forwarded traffic): drops new connections from `10.213.0.0/16` to RFC 1918 ranges, `100.64.0.0/10` (Tailscale) and link-local.
    - **`INPUT`** (traffic to the host itself): drops every new connection from `10.213.0.0/16`, whatever address it targets (bridge gateway, LAN or tailnet IP). `DOCKER-USER` never sees packets meant for the host, and without this a container could reach Vite on 5173 and the unauthenticated API behind it, for example to approve its own cards.
    - A systemd unit keeps both across reboots and Docker restarts.
  - **Replies still work:** the backend opens connections into containers, never the other way round, so established traffic is allowed.
  - **Not in this version:** the per-agent domain allowlist from ARCHITECTURE.
- **Four built-in tools, on when the computer is on** (reuses `risk.ts`):

  | Tool | Level |
  |---|---|
  | `workspace_list({ path? })` | `read` |
  | `workspace_read({ path, offset?, limit? })` | `read` |
  | `workspace_write({ path, content })` | `write-local` |
  | `workspace_exec({ command, cwd?, timeout? })` | `write-local` |

  - This matches ARCHITECTURE's examples: shell commands in the container are `write-local` and run freely, logged.
  - Paths are confined to `/workspace`.
  - `workspace_exec` runs `bash -lc`, with a 60 s timeout by default and at most 10 minutes. A Stop or an expired run kills the command's process group.
  - **No background processes.** When a command returns, times out or is cancelled, execd kills every process in the container except itself. That catches `nohup`, `setsid` and double-forks, which a process-group kill misses. Commands therefore run one at a time per container, queued. A chat answer and a task run share the queue.
    - **Why:** a process left running could watch a file and send it out. A free `workspace_write` of private data would then leak without a card. It would also hold the CPU, memory and process caps across answers.
  - Output is the exit code, stdout and stderr, each cut to the last 20,000 characters with a note.
  - The tools are on in chat and in task runs.
- **Computer output is untrusted content, and the computer is an outbound channel** (extends the connectors lockdown).
  - **Untrusted:** results of `workspace_exec` and `workspace_read` count as untrusted for the memory guard, because commands can fetch anything.
  - **Commands after private data:** once `privateSeen` is set, `workspace_exec` is `consequential` for the rest of that answer or run. The card shows the exact command and working directory. File list, read and write stay free, since they don't reach the network.
  - **Workspace taint:** a `workspace_write` or `workspace_exec` while `privateSeen` is set marks the agent's workspace **private** and records when (`workspaceLockedAt`).
    - From then on, any workspace list, read or exec sets `privateSeen` before it runs. File names can carry data too.
    - A `workspace_exec` in a locked workspace is gated **before** it runs, so even the first command of a fresh answer shows a card.
    - Data parked in a file can't leave through a later, unlocked answer.
  - **Unlocking:** the Computer section shows "Locked down — private data in the workspace". **Unlock** first lists the files changed since `workspaceLockedAt`, and offers **Delete these and unlock** or **Unlock anyway**. You see what you're releasing. Deleting also recreates the container (as Reset does), which wipes anything an approved command left outside `/workspace`; with no files changed, the button reads **Clear and unlock**.
  - **The model is told:** with the computer on, the preamble says to run commands before reading private data, as the web line does.
  - **Why:** a shell with internet access would otherwise be the easiest way around the web lockdown.
  - **Approval, not offline commands:** running locked-down commands with networking switched off would be smoother, but whether a non-root process can drop its own network inside gVisor isn't verified. It can replace the approval later if it proves to work.
- **The step cap rises when the computer is on** (changes `MAX_STEPS`). Writing, running and fixing code takes more steps than 20. An answer or run of an agent with its computer on gets 50 steps. Every other answer keeps 20. The daily task budget still caps what task runs cost.

## Goals

- Agents can write, run and keep code for their tasks, in a sandbox that matches the architecture and that the browser can later join.
- Nothing in the container can reach Alfred's internals, other agents or your networks, or hold a secret.
- The computer doesn't open a way around approvals for private data.

## Non-goals

- The browser, Xvfb, noVNC and takeover (the next spec on the same container).
- The per-agent outbound domain allowlist.
- A file browser or editor in the web app, and uploading or downloading workspace files.
- Disk quotas on the workspace volume, GPU, and containers sleeping when idle.
- Running the backend itself in Compose against the agent networks. The dev setup (backend on the host) is what's built and verified. Compose gets the socket proxy and the image, and the "backend in Compose" wiring is a known gap.

## Design

### Host setup — `scripts/setup-host.sh` (run once with sudo)

1. Install Docker Engine from Docker's apt repository, and gVisor from its apt repository.
2. Run `runsc install` to register the `runsc` runtime, then restart Docker.
3. Install `/etc/systemd/system/alfred-egress.service` (after `docker.service`). It (re)applies the rules for `10.213.0.0/16`:
   - **`DOCKER-USER`:** established and related traffic is accepted, and new traffic to private, Tailscale and link-local addresses is dropped.
   - **`INPUT`:** established and related traffic is accepted, so execd's replies to the backend still arrive. All other new traffic is dropped.
4. Print the next steps:
   - `docker compose up -d socket-proxy`
   - `docker compose build agent-image`
   - set `DOCKER_HOST=tcp://127.0.0.1:2375` in `.env`

The script is idempotent and prints every command before running it.

### Image — `agent/Dockerfile`

- Base `debian:trixie-slim`.
- Packages: `bash`, `ca-certificates`, `curl`, `git`, `python3`, `python3-pip`, `python3-venv`, `nodejs`, `npm`, `build-essential`, `ripgrep`, `jq`, `unzip`.
- User `agent` (uid 1000). The execution service lives in `/opt/execd`, and the entrypoint starts it.
- `agent/compose.yaml`, kept apart from the main `docker-compose.yml` so it needs no `.env`, has the socket proxy and a build-only service `agent-image` that tags `alfred-agent:latest`.

### Execution service — `agent/execd/` (TypeScript, no dependencies beyond Node)

- Every request needs `Authorization: Bearer <EXECD_TOKEN>`. execd removes `EXECD_TOKEN` from the environment of every command it starts. Known gap: commands run as the same uid as execd, so one can still read the token from `/proc/<pid>/environ` of execd or tini. It gains nothing the command doesn't already have (execd runs commands as that same user), so it stays until execd runs as its own user.
- **`POST /exec { command, cwd, timeoutMs }`:**
  - spawns `bash -lc` in its own process group under `/workspace`
  - returns `{ exitCode, stdout, stderr, truncated, durationMs, timedOut }`
  - `POST /exec/:id/cancel` kills the group
- **`POST /files/changed { since }`:** lists files under `/workspace` modified at or after `since`, for the Unlock dialog. `POST /files/delete { paths }` removes them.
- **After every command,** execd kills every process except itself, by walking `/proc`. The container runs as one user, so it may signal them all. A per-container mutex runs commands one at a time.
- **`POST /files/list|read|write`:** paths are resolved under `/workspace`, symlinks included, so nothing outside it is reachable. Reading is text, with 200,000 characters at most per call, and binary files are reported as binary.
- **`GET /health`.**

### Backend — `backend/src/computer/`

- **`docker.ts`:** a `dockerode` client on `DOCKER_HOST`. Without it, the Computer section says "Docker isn't set up", and turning the computer on is refused.
- **`manager.ts`:**
  - `enable(agentId)` allocates a subnet, then creates the network, the volume and the container (fixed config, a fresh token), starts it and waits for `/health`.
  - It also has `start`, `restart`, `reset` (remove the container, keep the volume, recreate), `deleteWorkspace` (remove the container and volume, recreate empty), `disable` (stop and remove the container, keep the volume) and `remove` (on agent delete: container, network and volume).
  - It starts containers at backend boot.
  - Status is kept in Postgres.
- **`tools.ts`:**
  - The four tools call execd.
  - **Activity rows:** "Ran: <command, first 80 characters> — exit N", "Wrote: <path>", "Read: <path>", "Listed: <path>".
  - **Risk:** `workspace_exec` becomes `consequential` when `privateSeen` is set. The raise lives in `runner.ts` `levelOf`, next to the `fetch_page` raise, so all lockdown levels are in one place. A `describeCall`-style card shows the command and working directory.
  - The workspace taint is set and checked here.
- **Runner:** `MAX_STEPS` is 50 when the agent's computer is enabled. The task run's 10-minute limit is unchanged.
- **Data:** a new `agent_computers` table.
  - Columns: `agentId` (primary key), `enabled`, `status` (`creating | running | stopped | error`), `error`, `containerId`, `subnet` (unique), `token`, `workspacePrivate`, `workspaceLockedAt`, `createdAt` and `updatedAt`.
  - **The token isn't encrypted.** It only opens that container's own execution service, which only the backend can reach.

### API

- `GET /api/agents/:id/computer` → `{ available, enabled, status, error, workspacePrivate }`. `available` is false when Docker or the image is missing, with the reason.
- `GET /api/agents/:id/computer/locked-files` → `[{ path, size, modifiedAt }]`, the files changed since the lock.
- `POST /api/agents/:id/computer` with `{ action: 'enable' | 'disable' | 'restart' | 'reset' | 'delete-workspace' | 'unlock' | 'unlock-delete' }` → the new state. `unlock-delete` removes those files first. Long actions return 202, and the UI polls.
- Deleting an agent also removes its computer.

### Frontend

- **A Computer section in agent settings:**
  - availability, with the setup hint when missing
  - an on/off switch
  - status, with Restart, Reset and Delete workspace (each confirmed)
  - the lock badge, with an Unlock dialog listing the changed files and offering "Delete these and unlock" or "Unlock anyway"
- **Activity rows** for the four tools.
- **The approval card** for a locked-down `workspace_exec` uses the existing card (summary `Run: <command>`, details: working directory).

### Docs

- **MVP.md:** move execution containers (code only) into scope, and keep the browser and takeover out.
- **ARCHITECTURE.md:**
  - §3 notes that the first version has no browser.
  - §5 adds that computer output is untrusted, and adds the exec lockdown and workspace taint.
  - §8 records the step cap of 50 with the computer on.
- **README:** host setup steps.

## Alternatives considered

- **Rootless Podman with gVisor:** no root daemon, but it departs from the architecture, and its Compose support is weaker.
- **bubblewrap on the host:** no install needed, but no gVisor and weak network control per agent.
- **`docker exec` instead of an execution service:** simpler, but the socket proxy would have to allow exec, which ARCHITECTURE denies, and the browser proxy later needs a service in the container anyway.
- **Network off for the computer entirely:** the safest option, but it removes `pip install` and fetching data, much of the point of code for tasks.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Two phases, multi-agent, in a separate git worktree.** The running dev backend applies migrations on save and is never stopped.
  - **Phase 1 (no Docker needed):** run in parallel.
    - **Backend (Opus):** the image, execd with unit tests run directly on the host against a scratch directory, the backend manager against a fake Docker client, tools, lockdown, migration, API, setup script and docs.
    - **Frontend (Sonnet):** the Computer section and activity rows.
  - **Then you run `scripts/setup-host.sh`.** Subagents can't use sudo.
  - **Phase 2:** the lead builds the image, starts the socket proxy, and live-tests on a scratch database: enable, code and persistence, the isolation curls, lockdown, reset and delete. Then the review and the merge.
