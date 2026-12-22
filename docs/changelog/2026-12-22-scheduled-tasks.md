# Scheduled tasks, notifications and a daily task budget

Agents now schedule their own work: in chat they create, list, change and cancel tasks (cron or a single time) with tools, and each agent has a Tasks panel with run history and pause/resume/run now/cancel/delete. A run only reaches the user when the agent calls `notify_user`, which posts a tagged message into the conversation and sends Web Push. Task runs stop for the day once an agent's task spend reaches its daily cap. Spec: `docs/specs/2026-12-22-scheduled-tasks.md`.

## Detail
- Scheduler is a 30 s loop in the backend over Postgres (`backend/src/scheduler.ts`), not Redis/BullMQ as ARCHITECTURE.md §10 plans: no extra service, works with PGlite in dev. At most 2 runs at once, 10-minute time limit per run. A run cut off by a restart or shutdown is marked failed ("interrupted by restart") and is not resumed; cron tasks run at their next time, one-off tasks retry up to 3 attempts.
- Restarts, stops and budget skips don't count towards the 3 failures that pause a cron task, because `dev:auto` restarts often.
- A one-off run that already notified counts as done even if it then fails, so a reminder is never sent twice.
- Prompt-injection guard: a run may change only its own task's schedule and notes, and cancel it, never its instructions or title. Notes, earlier run texts and notifications are passed to runs as labelled data, not instructions.
- The cap counts task runs only (`task_runs.cost`); chat cost is recorded and shown but never blocks tasks. Prices come from `config/models.json` (`price: { input, output }` per million tokens); a model without a price can't run tasks. Provider search fees aren't counted.
- Gemini models whose catalog entry lacks `tools.mixed` (e.g. Gemini 2.5 Flash) get no task tools: they can't combine Google Search with function tools.
- Backend notices ("cap reached", "paused after 3 failures", "didn't run") are assistant messages with a null provider, shown as notices, and prefixed `[Alfred notice]` in model history. Consecutive assistant messages are merged before sending to the model.
- The chat route now goes through `runAnswer` in `backend/src/runner.ts`, shared with task runs. Token usage is summed per step, so stopped answers now record usage and cost.
- `PGLITE_DIR` (may be `memory://`) and `MODELS_FILE` let tests and scratch servers avoid `data/pglite` and the real price table.
- Verified live on a scratch database with Gemini 4 Hydrogen and test prices: chat creating a one-off task, the scheduled run reading a page and notifying, the 15-minute rule, `list_tasks`, cancel from chat. Not verified: Web Push delivery to a device, the frontend in a browser, Anthropic/OpenAI providers.
- Review fixes not covered by tests yet:
  - Restart recovery keeps a not-yet-due one-off's time after an interrupted Run now.
  - A chat reschedule during a one-off's run isn't overwritten by `done`.
  - A failed `notify_user` insert doesn't count as delivered.
  - Data-section tags are stripped from notes and earlier run text, so they can't break out into the system prompt.
  - The frontend re-subscribes push after the VAPID keys change.
- Prices in `config/models.json` are from the providers' pricing pages on 2026-12-22. Gemini 3.8 Flash uses its 2027 price ($1.50/$7.50), not the introductory rate. `gpt-5.6` and `gemini-2.5-flash` have no price: OpenAI lists only `gpt-5.6-sol/-terra/-luna`, and Google no longer lists 2.5 Flash.
