# App version shown in the sidebar

The sidebar shows the version next to "Alfred", e.g. `v0.1.0-4-g4df347d`: the latest
annotated tag, commits since, and the commit (`-dirty` with uncommitted changes).

## Detail
- Resolved once by `git describe --tags --long --always --dirty` in `vite.config.ts`
  (dev-server start and build) and baked in as `__APP_VERSION__`; the running app never
  calls git. A new release is just a new annotated tag.
- Docker builds have no `.git`, so the frontend image takes an `APP_VERSION` build arg
  (`APP_VERSION=$(git describe …) docker compose up -d --build`); without it the version
  reads "unknown".
- In dev, the version updates whenever Vite restarts, which `npm run dev:auto` does when
  main moves. Uncommitted edits don't change it until then.
