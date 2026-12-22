# MVP built: agents, streamed chat, provider/model/level per agent

Fastify backend and React frontend implementing docs/MVP.md. Agents are stored in
Postgres with one message list each; answers stream via the AI SDK UI message
stream. Secrets come from `.env`; models from `config/models.json`.

## Detail
- Levels use the AI SDK v7 `reasoning` call option, and the levels offered per model
  come from the SDK's model catalog (`anthropicModelCapabilities` etc.), not from
  our own config. Replaces the planned per-provider option table.
- Local dev falls back to embedded PGlite (`data/pglite`) when DATABASE_URL is unset,
  because the dev machine has no Docker or Postgres. Same Drizzle migrations for both.
- The client sends only the new message; the server loads history from the DB, so
  the browser never holds the source of truth.
- Generation keeps running and is saved even if the browser disconnects
  (`consumeStream`); the Stop button calls `POST /api/agents/:id/stop` to end it on
  the server. The answer is saved once, after the stream ends, with whatever text was
  produced plus `error` if it failed. Answers with no text are left out of the history
  sent to the model.
- One generation at a time per agent: a second message while one is running gets a
  409, so the stored history can't interleave.
- Not verified: Docker Compose build (no Docker on the dev machine), real LLM answers
  (no API key available during the build), and the UI in a real browser.
- One answer at a time per agent (409 while one is running), so the stored history
  stays in order. Stop aborts the generation on the server (`POST /api/agents/:id/stop`);
  deleting an agent aborts its running answer. The answer is saved once, after the
  stream ends, keeping partial text on error or stop.
- Dev servers (Vite with `host: true`, backend on 0.0.0.0) are reachable from the
  whole LAN, not just the tailnet, with no login. Accepted for now so the dev server
  can be opened over the Tailscale IP.
