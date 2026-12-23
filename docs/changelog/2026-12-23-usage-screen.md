# Usage screen: tokens and cost per agent, chat and task

Built docs/specs/2026-12-23-usage-tracking.md. A **Usage** link under Approvals opens a screen
that adds up the tokens and cost already stored on answers, compactions and task runs over
today, the last 7 or the last 30 days: a total for all agents, then one card per agent split
into Chat and each task. Until now only per-message tokens and today's spend in the Tasks panel
were visible. `GET /api/usage?range=today|7d|30d` (`backend/src/usage.ts`) does the grouping in SQL.

## Detail
- Cost is summed as stored, never recomputed from tokens: a later price change doesn't rewrite
  history, and a model that gains a price later still shows its old usage as unpriced.
- "Unpriced" = a row with tokens and a null `cost`. Shown as *unpriced* when nothing in a cell
  was priced and "$x + unpriced" when part was, so unpriced usage never reads as $0.00.
- Known gap: a single stored row that mixes priced and unpriced usage (an answer or run that
  resumed after an approval on a different model, or a failed compaction folded into an answer)
  has a non-null summed cost and counts as fully priced. Telling them apart needs new tracking.
- Deleting a task cascades its `task_runs`, and deleting an agent cascades everything, so their
  usage drops off this screen and the totals shrink silently. No soft delete.
- "Last 7 days" / "Last 30 days" are calendar days including today, starting at local midnight
  in the server `TZ` (`startOfLocalDayBefore` in `time.ts`), not a rolling 168 hours. Today
  uses the same rules as `chatCostToday`/`taskCostToday`, so it matches the Tasks panel.
- Chat always shows first, even at zero; active and paused tasks show at zero; done, failed and
  cancelled tasks only with usage in the range. Agents with nothing in the range are left out.
- `money()` moved from `Tasks.tsx` to `format.ts`; `tokens()` added there (950, 12.8k, 182k, 1.28M).
