# Alfred

A self-hosted platform for always-on personal AI agents. See `docs/CONCEPT.md`,
`docs/ARCHITECTURE.md`, and `docs/MVP.md` for what is built so far.

## Setup

```bash
cp .env.example .env   # add at least one API key
npm install
```

Secrets live only in `.env`, which is git-ignored.

## Local development

```bash
npm run dev
```

Serves the web app over HTTPS at `https://<machine>.<tailnet>.ts.net:5173`, bound to the
machine's Tailscale IP only. `npm run dev` first runs `npm run dev:cert`, which fetches
or renews the machine's Tailscale certificate into `data/certs/` (needs HTTPS enabled in
the Tailscale admin console, and your user as Tailscale operator:
`sudo tailscale set --operator=$USER`). The backend listens on `127.0.0.1:3000` and is
reached only through Vite's `/api` proxy.

Without `DATABASE_URL`, the backend stores data in an embedded PGlite database in `data/`.

### Staying on the latest main

```bash
npm run dev:auto
```

Builds the app and serves the build: the backend from `backend/dist` (`npm start`) and the
frontend from `frontend/dist` with `vite preview`, on the same HTTPS address and port 5173
as `npm run dev`. It checks every 30 seconds (`ALFRED_POLL_SECONDS`) whether main moved.
New commits on origin's main are pulled (fast-forward only; skipped with a message when the
checkout isn't on main, has uncommitted changes, or has diverged). Whenever HEAD moves,
from a pull or a local commit, it builds the new version while the old one keeps serving,
then restarts the servers on the new build. When `package-lock.json` changed, it stops the
servers and runs `npm ci` first. A failed build stops the app, with the error in the log,
until main moves again. For live reload, use `npm run dev`. To run an existing build by
hand, use `npm run build` and then `npm start`.

The app is a PWA: open it on a phone and use "Add to Home Screen" (iOS) or "Install app"
(Android/desktop Chrome).

## Running with Docker Compose

Set `POSTGRES_PASSWORD` in `.env`, then:

```bash
APP_VERSION=$(git describe --tags --long --always --dirty) docker compose up -d --build
sudo tailscale serve --bg 8080   # HTTPS on your tailnet
```

The web app listens on `127.0.0.1:8080` only; Tailscale makes it reachable from your devices.
The backend bind-mounts `./data` for `data/secret.key` (below); create it writable by uid 1000
(the image's `node` user), e.g. `mkdir -p data && sudo chown 1000 data`.

## Connectors and the secret key

Connector passwords (e.g. an Apple ID app-specific password for iCloud Calendar) are stored in
the database encrypted with AES-256-GCM. The key is `ALFRED_SECRET_KEY` in `.env` (32 bytes,
base64: `openssl rand -base64 32`) or, when that is unset, `data/secret.key`, which Alfred
creates with mode 0600 on first start. Keep the key out of database backups, and back it up
separately: without it, every connection has to be reconnected. In local development the key
and the PGlite database share `data/`, so a copy of the whole folder holds both.

For iCloud Calendar, an Apple ID just for Alfred is recommended, with your calendars shared to
it: an app-specific password opens the whole iCloud account (mail, contacts, all calendars),
and which calendars an agent may use is enforced only by Alfred. Create the app-specific
password at appleid.apple.com. Changing the Apple ID's password revokes it; the agent's
settings then ask you to reconnect.

## Agent computers

An agent can have its own computer: a persistent Linux container (gVisor, its own Docker
network, no secrets) with a workspace at `/workspace`, where it writes and runs code. Turn it
on in the agent's settings. It needs a one-time host setup:

```bash
sudo scripts/setup-host.sh       # Docker Engine, gVisor (runsc), egress rules
cd agent                         # agent/compose.yaml; needs no .env
sudo docker compose up -d socket-proxy   # the backend's way to Docker
sudo docker compose build agent-image    # alfred-agent:latest
sudo docker compose build browser-image  # alfred-browser:latest
cd ..
echo 'DOCKER_HOST=tcp://127.0.0.1:2375' >> .env   # then restart
```

`scripts/setup-host.sh` is idempotent and prints every command it runs. It installs
`alfred-egress.service`, which keeps two sets of iptables rules for the agent networks
(`10.213.0.0/16`) across reboots and Docker restarts: forwarded traffic to private, Tailscale
and link-local addresses is dropped (the internet stays reachable), and every new connection
from an agent network to the host itself is dropped. Check them with
`sudo iptables -S ALFRED-EGRESS` and `sudo iptables -S ALFRED-INPUT`.

The backend never builds the image (the socket proxy denies builds); rebuild it with
`sudo scripts/build-image.sh` after changing `agent/` or `browser/` (add `--no-cache` for fresh
Debian packages); it builds both images. Then Reset a computer or browser to use the new image. Inside the container, `agent/execd/` is a small HTTP service on port 7000 that runs
commands and reads and writes workspace files for the backend; its tests run on the host:
`npx tsx --test agent/execd/*.test.ts`.

The second image, `alfred-browser`, is for an agent's browser, which runs in a container of its
own. In it, `browser/browserd/` relays Chromium's debugging connection and the VNC screen to the
backend on port 7001; its tests run on the host (after `npm ci` in that folder):
`npx tsx --test browser/browserd/*.test.ts`.

## Models

Models offered per provider are listed in `config/models.json`. Reasoning levels per
model come from the AI SDK's model catalog. After changing the database schema in
`backend/src/db/schema.ts`, run `npm run db:generate -w backend`; migrations run at startup.
