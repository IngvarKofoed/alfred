# `npm run dev:auto` follows main and restarts the dev servers

`scripts/run-dev.mjs` runs `npm run dev`, fast-forwards to origin's main when it moves,
and restarts the dev servers whenever HEAD moves (pull or local commit), running
`npm ci` first when package-lock.json changed.

## Detail
- Modelled on claude-hive's `scripts/run-hive.mjs`, but triggered by polling git
  (default every 30s, `ALFRED_POLL_SECONDS`) instead of an update exit code.
- Pulls only by fast-forward, only on main, only with no uncommitted tracked changes;
  otherwise it logs the reason once and keeps running the current code.
- The dev command runs in its own process group so restarts stop the whole tree
  (npm, tsx, vite). Ctrl+C is handled by the script for the same reason.
- When the script itself changes, it runs `npm ci` if needed, then hands over to the
  new version as a child process (as run-hive does).
- Tested against a scratch bare remote with a dummy command: remote pull, local
  commit, divergence refusal, self-handover, lockfile step, Ctrl+C cleanup. Not tested
  with the real `npm run dev`.
