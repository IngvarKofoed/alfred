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

## Models

Models offered per provider are listed in `config/models.json`. Reasoning levels per
model come from the AI SDK's model catalog. After changing the database schema in
`backend/src/db/schema.ts`, run `npm run db:generate -w backend`; migrations run at startup.
