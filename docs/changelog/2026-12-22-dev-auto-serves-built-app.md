# `npm run dev:auto` serves the built app

`dev:auto` now builds both workspaces and serves the build (backend `npm start`, frontend
`vite preview`) on the same HTTPS address and port 5173, so the installed PWA opens dark and
loads a few bundled files instead of hundreds of dev modules. When main moves, the new
version builds while the old one serves. An inline dark background in `index.html` makes the
first paint dark whatever else is slow. `npm run dev` keeps live reload.

## Detail
- Builds on `dev-auto-restart-on-main`: the pull rules, local-commit trigger, `npm ci` on
  lockfile change, self-handover and process-group stop are unchanged.
- **Staged build in `dist-next`.** Each workspace builds with `-- --outDir dist-next`, and
  `dist-next` replaces `dist` only once the servers have stopped. Building in place would
  break the running app: `vite build` empties `frontend/dist` under `vite preview`. `tsc`
  never cleans its out-dir, so `dist-next` is deleted before every build. It sits at the
  same depth as `dist`, so the backend's `import.meta.dirname` paths resolve the same.
  `dist-next/` is gitignored so the sidebar's `git describe --dirty` stays clean.
- **Downtime only in two cases:** a `package-lock.json` change (servers stop before
  `npm ci` replaces `node_modules`) and a change to `scripts/run-dev.mjs` (servers stop,
  the new version builds at its own startup).
- **A failed build stops the app** and starts nothing until HEAD moves again, at startup
  too. Keeping the last good build running was rejected so a broken main can't be missed.
- **Two server children, not one shell command.** `run-dev.mjs` spawns `npm start -w backend`
  and `npm run preview -w frontend` in their own process groups; when either exits, the other
  is stopped and both restart after 5 s. A combined `( … & … & wait)` only exits once both
  children have, so a crashed backend would sit behind a live `vite preview`. The root
  `npm start` uses that combined form for running a build by hand. `ALFRED_RUN_CMD` replaces
  the pair with one command for testing.
- Backend `npm start` now loads `../.env` and binds `127.0.0.1`; the Docker image runs
  `node backend/dist/server.js` directly and still binds `0.0.0.0`.
- **Verification gaps:** tested in a scratch clone with a dummy `ALFRED_RUN_CMD` (and the
  pair pointed at two dummies) plus a `vite preview` smoke run on a spare port. The real
  servers on port 5173, the installed PWA's dark start, and killing the real backend were
  not run, since they need the owner's running `dev:auto` stopped.
