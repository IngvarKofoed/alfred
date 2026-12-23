# Agent computers: a sandboxed container per agent for code

An agent can now have its own computer: a persistent Docker container under gVisor (`runsc`) with a workspace volume. The agent writes and runs code there through four tools (`workspace_list`, `workspace_read`, `workspace_write`, `workspace_exec`). The container can reach the internet but not the LAN, the tailnet, the host or other agents, and holds no secrets. It's off by default, turned on per agent under Computer in settings, and needs a one-time `sudo scripts/setup-host.sh`. Spec: `docs/specs/2026-12-23-agent-computers.md`. This is ARCHITECTURE §3 without the browser.

## Detail
- **Docker access only through `docker-socket-proxy`** (`agent/compose.yaml`, `127.0.0.1:2375`, `DOCKER_HOST`).
  - Exec start, build, info, swarm and system calls are denied (checked live: 403). Exec create is allowed through the containers section but can't be started.
  - The backend builds container configs in code from fixed values, because the proxy filters endpoints, not bodies.
  - `DOCKER_HOST=unix://` is refused.
- **Compose:** the proxy and the image live in `agent/compose.yaml`, not the main `docker-compose.yml`, which demands `POSTGRES_PASSWORD` for every command, even when only the proxy is started.
- **Execution service:** commands go through `agent/execd` (HTTP, a bearer token per container), not `docker exec`. The token is removed from commands' environment.
  - **One command at a time per container,** and after each command every other process is killed (`/proc` walk), so no background process can wait to send out a file later.
  - `tini` is PID 1 against zombies.
- **Egress:** the rules sit in their own iptables chains (`ALFRED-EGRESS` from `DOCKER-USER`, `ALFRED-INPUT` from `INPUT`) for `10.213.0.0/16` only, kept by `alfred-egress.service`.
  - `INPUT` is needed because `DOCKER-USER` never sees traffic to the host itself. Without it, a container could reach Vite and the unauthenticated API and approve its own cards.
  - Checked live: the LAN, the tailnet IP on 5173, the gateway on 5173 and 3000, `docker0` and the host's SSH all time out, while the internet works.
- **DNS under gVisor:** Docker's embedded resolver (`127.0.0.11`) doesn't answer under runsc. It depends on an iptables redirect inside the container's namespace, which gVisor's network stack ignores. Containers therefore get a read-only bind of `data/agent-resolv.conf` (`1.1.1.1`, `9.9.9.9`) over `/etc/resolv.conf`; `AGENT_RESOLV_CONF` overrides the path.
- **Lockdown, as decided with the user:**
  - After private connector data, `workspace_exec` is consequential, with a card showing the exact command. This happens in `levelOf`, next to `fetch_page`.
  - A write or exec while private data is in the answer locks the workspace (`workspaceLockedAt`). In a locked workspace, list, read and exec set `privateSeen` before running, so even the first exec of a fresh answer is gated.
  - Unlock lists the files changed since the lock and offers "Delete these and unlock". Checked live with the local mail server.
  - Deleting on Unlock also recreates the container (as Reset does), so data an approved command left outside `/workspace` (in `/tmp` or the root filesystem) is wiped. It lists files in pages until none are left, includes new and empty directories and `.home/.cache`, and with nothing listed the button reads "Clear and unlock".
  - Exec and read output counts as untrusted.
  - Offline commands were rejected: whether a non-root process can drop its network inside gVisor isn't verified.
- **The step cap is 50 when the computer is on** (otherwise 20).
- **Container limits:** 2 CPUs, 2 GB memory, 512 processes. `HOME=/workspace/.home`, so pip and npm installs survive Reset. `/etc/profile.d/alfred-path.sh` puts their bin folders on `PATH` for `bash -lc`.
- **Known gaps:**
  - **The execd token is readable by commands** through `/proc/<pid>/environ` of execd or tini, because both run as uid 1000. It gains nothing, since execd runs commands as that same user; a separate uid for execd would close it.
  - The backend in Compose isn't wired to agent networks; dev, with the backend on the host, is what's built.
  - No IPv6 rules, no disk quota, and no domain allowlist.
  - A firewall flush (for example a ufw reload) drops the rules until the unit runs again.
  - Docker sets the FORWARD policy to DROP, which can break other forwarding on the host.
- **Verified:**
  - 221 backend tests and 33 execd tests pass.
  - Live with Gemini 4 Hydrogen on a scratch database: create, code, persistence across Reset, pip, the isolation checks, lockdown and unlock, and agent delete cleanup.
  - Gemini refused to run the isolation probes even as the owner's test, so those were run directly against execd.
- **The code review fixed:** commands over 5 minutes failing (undici's 300 s headers timeout; execd calls now have no fetch timeout beyond their own deadline), computers stuck in `error` when the backend starts before the socket proxy at boot (it retries for a while), two temporary containers racing, the on/off switch hidden when Docker is unavailable (`disable` needs no Docker), and a deleted agent's leftover network blocking its subnet (new subnets skip ones held by `alfred.agent` networks).
- **Not verified:** the web UI in a browser, the PATH fix (it needs an image rebuild), and Stop cancelling a running command in a live run (unit-tested only).
