# Task details show what the next run remembers

**Show details** in the Tasks panel now shows everything a task's next run is given from earlier runs: its notes, the last 3 run summaries and the last 5 notifications it sent. You can see what it will treat as already reported, for example which emails it has already alerted on. They come from `GET /api/tasks/:id/memory`.

## Detail
- **One query for both:** the history queries were moved out of `modelRun` into `taskMemory()` in `scheduler.ts`, which the run and the route both call, so the panel can't drift from what a run sees. That includes resetting at unlock (`historyFrom`).
- **Refreshed** when the last run or the notes change, and after an unlock (`historyFrom`), so pre-unlock history drops out at once.
- **Verified** by a test next to the unlock test (280 backend tests pass), and the frontend builds. Not looked at in a browser.
