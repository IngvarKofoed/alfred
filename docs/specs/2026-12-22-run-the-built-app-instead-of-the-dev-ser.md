# `npm run dev:auto` serves the built app

The installed PWA flashes white and loads slowly on every cold start, because
`npm run dev:auto` runs the Vite dev server: hundreds of separate modules, and CSS
that only applies once the JavaScript has run. This change makes
`scripts/run-dev.mjs` build the app and serve the result instead: the backend from
`backend/dist` under `npm start`, the frontend from `frontend/dist` under
`vite preview`, on the same HTTPS address and port 5173 as today, so the installed
PWA keeps working. When main moves, the script builds into a side folder while the
old servers keep serving, then stops them, swaps the new build in and starts again.
An inline dark background in `frontend/index.html` makes the first paint dark
whatever else is slow.

## Outcome

**What you get:**

- `npm run dev:auto` serves the built app: the PWA opens dark from the first frame
  and loads a handful of bundled files instead of hundreds of modules.
- The same address (`https://<tailnet host>:5173`) and the same installed PWA, with
  no reinstall.
- A commit on main, pulled from origin or made locally, shows up in the app within
  one poll plus the build time, with the old version serving until the new one is
  ready.
- A broken build stops the app with the error in the log, and the next commit on
  main tries again.

**How to verify:**

- Run `npm run dev:auto` and open the installed PWA: it starts dark with no white
  flash, chat and settings work (the `/api` proxy works), and the browser's network
  panel shows bundled `/assets/*.js` files rather than `/src/...` modules.
- `ss -ltnp` shows the backend on `127.0.0.1:3000` only and `vite preview` on the
  Tailscale IP, port 5173.
- Make a commit on main that changes visible text. While the log says it is building,
  reload the app: the old version still loads fully. Within about 30 s plus the build,
  the new text shows and the sidebar version has moved.
- Kill the backend process (`node dist/server.js`): the log says it exited, and
  within about 5 s both servers are back and chat works again.
- Commit a TypeScript error on main: the log shows the build error, the app stops
  and doesn't restart on its own; committing a fix brings it back.

## Key decisions

- **Build into `dist-next`, swap after stopping** (new). Both workspaces build into a
  `dist-next` folder next to `dist`; only after the servers have stopped does the
  script replace `dist` with it. Building in place would break the running app:
  `vite build` empties `frontend/dist` first, so `vite preview` would 404 during the
  build. `dist-next` sits at the same depth as `dist`, so the backend's
  `import.meta.dirname` paths (`../../drizzle`, `../../config/models.json`,
  `../../../data/pglite`) resolve the same.
- **Out-dir passed as an argument** (extends). The script runs
  `npm run build -w backend -- --outDir dist-next` and the same for `-w frontend`;
  npm appends the flag to the last command in each build script (`tsc` and
  `vite build`). The workspace build scripts stay as they are, so `npm run build`
  and the Docker builds are unchanged.
- **Two server children, restarted together** (extends). After
  `node scripts/dev-cert.mjs`, `run-dev.mjs` spawns `npm start -w backend` and
  `npm run preview -w frontend` as two children of its own, each in its own process
  group. When either exits, it stops the other and restarts both after the existing
  5 s delay. One combined `( … & … & wait)` command wouldn't work: it exits only
  once both children have, so a crashed backend would sit behind a live
  `vite preview` with nothing restarting it. `ALFRED_RUN_CMD`, when set, replaces the
  pair with that one command (for testing with a dummy). A root `npm start` with the
  same pair stays as a convenience for running the built app by hand.
- **Backend `npm start` loads `.env` and binds localhost** (extends). It becomes
  `HOST=127.0.0.1 node --env-file-if-exists=../.env dist/server.js`, mirroring the
  dev script. Docker is unaffected: its image runs `node backend/dist/server.js`
  directly and still gets `0.0.0.0`.
- **`vite preview` configured like the dev server** (extends). `vite.config.ts` gets
  a `preview` block with the same `devServer()` host/HTTPS/allowed-hosts, the same
  `/api` proxy, `port: 5173` and `strictPort: true`. Same origin means the PWA's
  scope, service worker and push subscription all carry over.
- **A failed build stops the app and waits** (diverges). Today the script always
  starts the servers, even after a failed `npm ci`. Now a failed build, at startup
  or after main moves, logs the error, stops the servers and starts nothing until
  HEAD moves again. Keeping the last good build running is out of scope.
- **Downtime only where unavoidable** (extends). When `package-lock.json` changed,
  `npm ci` replaces `node_modules` under the running servers, so the script stops
  them first and then builds. When the script itself changed, it stops the servers
  and hands over, and the new version builds at startup. Both are rare.

## Goals

- Fast, flash-free cold start of the installed PWA under `dev:auto`.
- No downtime for an ordinary commit on main: the build happens while the old
  version serves.
- Keep every existing `dev:auto` behaviour: the pull rules, local-commit trigger,
  `npm ci` on lockfile change, self-handover, process-group stop, Ctrl+C cleanup.

## Non-goals

- Live reload in `dev:auto`, or a switch to bring it back. Plain `npm run dev` keeps
  it.
- Keeping the last good build running when a new build fails.
- Changing when the script pulls.
- Caching the app shell in the service worker; it stays "caches nothing".
- nginx cache headers for `/assets/` in the Docker build.
- Changing `npm run dev` itself.

## Design

### `scripts/run-dev.mjs`

A new `build()` step: `rm -rf backend/dist-next frontend/dist-next` (a leftover from
an interrupted build would otherwise carry stale files, as `tsc` never cleans its
out-dir), then the two workspace builds into `dist-next`, backend first. It returns
false on the first non-zero exit. A separate `swap()` replaces each `dist` with its
`dist-next` (`rm -rf dist`, then rename), called only while the servers are stopped.

Startup becomes: `build()`; on success `swap()` and `start()`; on failure log
"Build failed; not starting. Waiting for main to move." and keep polling.

`tick()` after HEAD moves from `current` to `next`:

1. If `package-lock.json` changed: `stop()`, then `npm ci` (failure is logged and the
   build below will most likely fail too).
2. If this script changed: `stop()`, hand over as today (after `npm ci` if needed).
   The new version builds at its own startup.
3. `build()`. On failure: log it, `stop()`, set `current = next`, start nothing.
4. On success: `stop()`, `swap()`, `start()`, set `current = next`.

`current` moves to `next` in both outcomes, so a failed build isn't retried every
poll; the next move of HEAD is the next try. `start()` now spawns the two server
children (see Key decisions), and `stop()` signals both process groups and waits for
both to be gone. The crash restart covers either server: if the backend or
`vite preview` exits on its own, the other is stopped and both restart in 5 s. A
failed build never reaches `start()`, so it can't loop. `busy` already keeps a second tick
out while a build runs. Ctrl+C during a build stops the servers and exits as today;
the half-built `dist-next` is cleared by the next `build()`.

The header comment and the log lines say "servers" rather than "dev servers", and
describe build-then-swap.

### Package scripts and config

- Root `package.json`: a `start` script,
  `node scripts/dev-cert.mjs && (npm start -w backend & npm run preview -w frontend & wait)`,
  for running the built app by hand; `run-dev.mjs` doesn't use it.
- `backend/package.json` `start`: `HOST=127.0.0.1 node --env-file-if-exists=../.env dist/server.js`.
- `frontend/vite.config.ts`: a `preview` block with the same binding as `server`
  (computed for `command === 'serve'`, which `vite preview` also reports), plus
  `port: 5173`, `strictPort: true` and the `/api` proxy. The `__APP_VERSION__` define
  is baked in at build, so the sidebar shows the built commit.
- `.gitignore`: `dist-next/`.

### `frontend/index.html`

In `<head>`, before the manifest link:
`<meta name="color-scheme" content="dark" />` and
`<style>html { background: #16181d; color-scheme: dark; }</style>`, matching `--bg`
in `styles.css` and the existing `theme-color`. It also helps `npm run dev`.

### Docs

- `docs/MVP.md` "Running it": a line saying `npm run dev:auto` builds the app and
  serves the build (backend `npm start`, frontend `vite preview` on the same HTTPS
  address), rebuilding when main moves, and that `npm run dev` keeps live reload.
- `README.md`, the `npm run dev:auto` section: it builds and serves the built app
  instead of restarting the dev servers, and `npm run dev` keeps live reload.
- `docs/changelog/2026-12-22-dev-auto-serves-built-app.md`, citing
  `dev-auto-restart-on-main`, with the staged-build reason and the two downtime cases
  in its Detail.

## Open questions

- **Q:** Should a script self-update also build before stopping, so it has no
  downtime either (e.g. the old version builds and passes `ALFRED_PREBUILT=<sha>` to
  the new one)? **Default:** no. Script changes are rare, and the new version should
  build with its own build steps.
- **Q:** Should `npm ci` install into a side folder too, to avoid the lockfile
  downtime? **Default:** no. A few minutes of downtime on a dependency change is fine
  for a single-owner test setup.

## Alternatives considered

- **Build in place with `npm run build`.** Simplest, but `vite build` empties
  `frontend/dist` under the running `vite preview`, breaking the app for the length of
  the build, which the brief rules out.
- **Two alternating build folders with a symlink.** Zero-gap swap, but `vite preview`
  and the backend resolve paths at startup anyway, so the servers restart regardless;
  the rename adds no real downtime over that.
- **Keep the old build serving when a build fails** (raised in review). Less code
  and no outage, but the person chose in Refine that a failed build stops the app,
  so a broken main can't be missed.
- **One server command exiting with either child** (`bash -c` with `wait -n`).
  Works, but two children in `run-dev.mjs` were preferred.
- **Serving the frontend from the backend (Fastify static).** One process instead of
  two, but it diverges from the Docker layout (nginx) and would need its own HTTPS
  setup; `vite preview` reuses the existing config.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Single agent, Opus 5.5.** Most of the work is the start/build/stop/swap ordering
  in `run-dev.mjs`, where the bugs would be in process state no diff shows; the
  config, HTML and doc edits are a few lines each and hang off it.
- Test it as the `dev-auto-restart-on-main` entry did, against a scratch clone and
  bare remote with a dummy `ALFRED_RUN_CMD`, since the real servers need port 5173. Never stop the owner's running `dev:auto`/backend to test.
