# Usage screen

Alfred already records tokens and cost for every chat answer (`messages`), every compaction
(`compactions`) and every task run (`task_runs`), but shows only fragments: tokens on each chat
message, and today's spend in the Tasks panel. This adds one **Usage** screen, reached from the
sidebar, that adds those stored numbers up over today, the last 7 days or the last 30 days: a total
for all agents, then one card per agent split into Chat and each of its tasks by name. It's read-only
over existing rows: no new tracking, no schema change, and cost is taken as stored, not recomputed.

## Outcome

**What you get:**

- A **Usage** link in the sidebar, under Approvals, opening a screen with a Today / Last 7 days /
  Last 30 days switch.
- A total for all agents ($ large, tokens in and out beside it), then one card per agent, most
  expensive first, with a Chat row and a row per task (In, Out, Cost).
- Usage on a model without a price shows its tokens and *unpriced* instead of $0; a mix shows
  "$x + unpriced".
- On a phone, each row's In/Out fold into one line under its name.

**How to verify:**

- Send a chat message to an agent and open Usage on Today: that agent's Chat row grew by the
  answer's tokens, and its Today numbers match "Chat today" and "Tasks today" in its Tasks panel.
- Use "Run now" on a task, then reload Usage: the task's row shows the run's tokens and cost,
  and the agent's and overall totals grew by the same amount.
- Switch an agent to a model with no price (e.g. GPT-5.6), chat once, open Usage: its Chat row
  shows "+ unpriced" (or *unpriced* if it's the only usage), never a bare $0.
- Cancel a task that has run: on a range covering that run it's still listed, marked cancelled.

## Key decisions

- **Sums stored rows only** (reuses). Chat = `messages` with no `taskId` plus `compactions`;
  a task = its `task_runs`. These are exactly the rules `chatCostToday` and `taskCostToday` in
  `backend/src/cost.ts` already use, so the Today view agrees with the Tasks panel to the cent.
- **Cost as stored, never recomputed** (reuses). A row's `cost` was set from
  `config/models.json` when the call was made. A later price change doesn't rewrite history, and
  a model that gains a price later still shows its old usage as unpriced. Recomputing from tokens
  is ruled out by the brief ("no changing how cost is computed").
- **Moves the Usage screen into MVP scope** (extends). The build adds a fourth screen, Usage, to
  the Web app section of `docs/MVP.md`. It implements part of ARCHITECTURE.md §8 ("The UI shows
  cost per agent, per run and per day"): per agent and per task over a range, not per run or day.
- **"Unpriced" = tokens recorded but `cost` null** (new). That's how `costOf` already marks an
  unpriced model. Each row carries priced $, token totals and an `unpriced` flag; the UI shows
  *unpriced* when nothing in it was priced and "$x + unpriced" when part was.
- **One endpoint, grouped in SQL** (new). `GET /api/usage?range=today|7d|30d` in a new
  `backend/src/usage.ts`, three `GROUP BY` queries (by agent; by agent and task), shaped into
  agents → rows on the server. No per-agent fan-out from the browser.
- **Ranges are local calendar days** (extends). "Today" starts at `startOfLocalDay` (server
  `TZ`), as the daily cap does; "Last 7 days" starts at local midnight six days earlier, "Last 30"
  29 days earlier, both including today.
- **New top-level route `#/usage`** (extends). Same shape as `#/approvals` in `App.tsx`: a nav
  link, a `main-header` with back arrow, and a `Usage.tsx` component. `money()` moves from
  `Tasks.tsx` to `format.ts` so both use the same rule.

## Goals

- See what each agent, and all agents together, cost in tokens and $ over a chosen period.
- See which tasks the money goes to, next to chat.
- Never show unpriced usage as free.

## Non-goals

- $ on each chat message, a per-agent Usage panel, per-model breakdowns, per-day charts.
- New budgets or caps; changing how cost is computed; provider search fees.
- Keeping usage after a task or agent is **deleted** (see Design: deleted rows cascade away).
- CSV export or external billing.

## Design

### What counts

| Row | Source | Range column |
|---|---|---|
| Chat | `messages` where `task_id IS NULL`, plus `compactions` | `created_at` |
| Task *title* | `task_runs` for that `task_id` | `started_at` |

For each source and group: `sum(input_tokens)`, `sum(output_tokens)`, `sum(cost)`, and
`bool_or(cost IS NULL AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL))` as `unpriced`.
User messages and backend notices have no tokens, so they add nothing and don't flag anything.
Notifications posted by task runs carry `taskId` and no cost (their cost is on the run), so they
never double-count. A failed compaction's cost already sits on the answer's `cost` (`chat.ts`), so
it's counted once, in Chat. A run paused for approval counts what it stored so far; the rest lands
when it finishes.

Known gap: one stored row can mix priced and unpriced usage and still have a non-null `cost`.
That happens when an answer or task run is paused for approval and continues after the agent's
model changed, or when a failed compaction's cost is folded into an answer. `addCost` treats
null as 0 (`chat.ts`, `scheduler.ts`). Such a row counts as fully priced, because only the summed
cost is stored; telling them apart would need new tracking.

Messages from a deleted task have `task_id` set null but no tokens, so they don't leak into Chat.
Deleting a task cascades its `task_runs`, and deleting an agent cascades everything, so their
usage disappears from this screen. That follows from "no new tracking"; the delete button already
says what it removes.

### API

`GET /api/usage?range=today|7d|30d` (default `7d`; anything else is a 400):

```ts
type UsageCell = { inputTokens: number; outputTokens: number; cost: number; unpriced: boolean };
type UsageResponse = {
  range: 'today' | '7d' | '30d';
  since: string;                       // ISO, the local midnight the range starts at
  total: UsageCell;
  agents: {
    id: string; name: string; provider: string; model: string;
    total: UsageCell;
    rows: ({ kind: 'chat' } & UsageCell
          | { kind: 'task'; taskId: string; title: string; status: TaskStatus } & UsageCell)[];
  }[];
};
```

`usage.ts` exports `usageSince(range, now)` (the start date, built on `startOfLocalDay` and the
`time.ts` wall-clock helpers so DST days come out right) and `usageReport(range, now)`. Totals are
summed on the server so the browser never adds money; sums are rounded to 6 decimals like
`computeCost`.

Which rows and agents appear:

- An agent appears if anything in it has tokens or cost in the range. Agents sort by `total.cost`
  descending, then name.
- Inside a card, Chat is always first (shown even at zero). Then tasks that are `active` or
  `paused` (shown even at zero, so you see a quiet task is quiet), and `done`, `failed` or
  `cancelled` tasks only if they have usage in the range. Tasks sort by cost descending, then title.

### Screen

`frontend/src/Usage.tsx`, rendered by `App.tsx` for `#/usage`, with a **Usage** link in the
sidebar nav directly under Approvals (`active` class when open). It fetches on open and on range
change, and reloads through `useRefresh` like the other panels. The chosen range lives in
component state, default Last 7 days.

Layout, in the app's existing dark theme and card styles:

- Header "Usage" with the back arrow on narrow screens, as on Approvals.
- A three-button segmented switch: Today, Last 7 days, Last 30 days.
- A total card: label "All agents", the $ total large, a "+ unpriced usage" badge when any usage
  was unpriced, and "N in · N out" tokens with thousands separators.
- One card per agent, using the task-card style: the agent's name linking to its chat, its
  current model name small beside it, and the agent's cost on the right. Below, a table with
  columns In, Out, Cost and a row for Chat and each task. An ended task's name is followed by
  "· done", "· failed" or "· cancelled" in muted text.
- Token cells are compact (`950`, `12.8k`, `182k`, `1.28M`); a new `tokens()` helper in
  `format.ts`. Cost cells use `money()` (four decimals under $0.10, else two), *unpriced* in
  muted italics when nothing was priced, or the amount followed by a small "+ unpriced".
- A footnote: "Chat includes answers, the memory flush and summaries. Costs come from the prices
  in config/models.json; provider search fees aren't included."
- Below 720 px the In and Out columns hide and each row shows "12.8k in · 950 out" on a second
  line under its name.
- The All-agents total and each agent's header cost follow the same unpriced rule as the cost
  cells: *unpriced* when `cost` is 0 and `unpriced` is true, the amount plus "+ unpriced" when
  mixed. Both `total` cells carry the flag, so a GPT-5.6-only agent never shows a bare $0.00.
- No agents with usage in the range: an empty state, "No usage in this period."

The mockup (`docs/mockups/usage-tracking-bf9637/`, not committed) can be used as a reference for
the CSS during the build.

## Open questions

- **Q:** Should "Last 7 days" be 7 calendar days including today, or a rolling 168 hours?
  **Default:** calendar days including today, so it lines up with how "Today" and the daily cap
  already work.
- **Q:** Should the card show the agent's *current* model, though past usage may come from
  others? **Default:** yes, as a label only, matching the sidebar; per-model breakdown is out of
  scope.

## Alternatives considered

- **Recompute cost from tokens and today's prices.** Would price old unpriced usage, but changes
  how cost is computed and rewrites history when a price changes. Rejected by the brief.
- **Reuse `/api/agents/:id/tasks` per agent.** Only knows "today" and would mean one request per
  agent. Rejected for a single grouped endpoint.
- **Soft-delete tasks to keep their usage.** That's new tracking; out of scope.
- **Footnote "Deleted tasks and agents aren't included."** Suggested in review; the owner chose
  to keep the screen as written, with totals shrinking silently after a delete.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Multi-agent: the lead plus 1 chunk, in sequence.** The lead builds `backend/src/usage.ts`,
  the route in `server.ts` and the `UsageResponse` type in `frontend/src/api.ts`, which settles
  the contract and the unpriced and row-listing rules. Then one subagent builds `Usage.tsx`, the
  `#/usage` route and nav link in `App.tsx`, the `money()`/`tokens()` move into `format.ts` and
  the styles against that type.
- **Opus 5.5 lead, Sonnet 5.5 for the screen.** The SQL carries the counting rules that must
  match `cost.ts`; the screen follows a settled type and an existing panel pattern.
