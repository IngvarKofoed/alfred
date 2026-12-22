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

## Models

Models offered per provider are listed in `config/models.json`. Reasoning levels per
model come from the AI SDK's model catalog. After changing the database schema in
`backend/src/db/schema.ts`, run `npm run db:generate -w backend`; migrations run at startup.
