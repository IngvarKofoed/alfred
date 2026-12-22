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

Opens the web app at http://localhost:5173 (backend on :3000). Without
`DATABASE_URL`, the backend stores data in an embedded PGlite database in `data/`.

## Running with Docker Compose

Set `POSTGRES_PASSWORD` in `.env`, then:

```bash
docker compose up -d --build
sudo tailscale serve --bg 8080   # HTTPS on your tailnet
```

The web app listens on `127.0.0.1:8080` only; Tailscale makes it reachable from your devices.

## Models

Models offered per provider are listed in `config/models.json`. Reasoning levels per
model come from the AI SDK's model catalog. After changing the database schema in
`backend/src/db/schema.ts`, run `npm run db:generate -w backend`; migrations run at startup.
