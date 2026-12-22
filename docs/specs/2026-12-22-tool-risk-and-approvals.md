# Tool risk levels and approvals

Every tool call an agent makes gets a **risk level**: `read`, `write-local` or `consequential`. A `consequential` call never runs without your explicit approval. The answer, or task run, that made the call **pauses durably**. Its state is saved in Postgres, so it survives restarts. You get a push notification and see the exact action with its arguments. When you decide, the same answer continues where it stopped: approved calls run, rejected ones are reported to the agent. Each tool has a default level in code. Per agent you can only make a level **stricter**, and an agent's instructions can never lower one. No current tool is consequential, so this spec adds no new capability. It builds the gate that calendar, email, MCP and the browser will go through, and it's testable today by raising an existing tool such as `create_task`.

This implements ARCHITECTURE.md §5 (tool risk levels, approval gate) and the `awaiting_approval` state of §2 for this one case. The build moves tool risk levels and approvals into scope in MVP.md. It builds on the AI SDK v7's own tool approval: `streamText`'s `toolApproval` option ends a step with a `tool-approval-request`, and a later `streamText` call with a `tool-approval-response` in the messages runs or denies the call and continues.

## Outcome

**What you get:**

- **Tool permissions per agent.** In an agent's settings, each of its tools is listed with its default level. You can raise any tool to "ask me first" (`consequential`), but never lower it below its default.
- **Approval in the chat.** When the agent calls a tool that needs approval, the answer pauses. The chat shows a card with the tool, a plain description, and the **exact arguments** (e.g. the task's title, instructions and schedule), with **Approve** and **Reject** (with an optional reason).
- **Approval from your phone.** A push notification "Approval needed" opens an **Approvals** inbox listing every pending request across agents, with the same card.
- **The answer continues where it stopped.** Approved calls run and the agent carries on. After a reject, the agent is told it was denied (with your reason) and responds to that.
- **Task runs can wait too.** A scheduled run that hits a gated tool pauses until you decide, without holding a run slot.
- **Nothing is lost on a restart.** A pending approval survives a backend restart, and you can still approve it afterwards.

**How to verify:**

- In settings, raise `create_task` to "ask me first", then ask the agent for a task. A card with the exact task appears in the chat and a push arrives. Approve: the task is created and the answer continues ("Done, I created …"). Repeat and reject with "not now": no task, and the agent acknowledges it.
- With an approval pending, restart the backend (`dev:auto` does this on a commit). The card is still there, and approving still continues the answer.
- Raise `notify_user` to "ask me first" and press **Run now** on a task that notifies. The run shows "Waiting for approval" in the Tasks panel. Approving from the inbox posts the notification and finishes the run.
- Try to lower `fetch_page` below `read`, or lower a raised tool below its default, through the API. It's refused.

## Key decisions

- **Risk is declared per tool, and per action where one tool does several things** (new). Each Alfred tool gets `risk(input) → 'read' | 'write-local' | 'consequential'` next to its definition. For example, `memory` is `read` for `view` and `write-local` otherwise. A registry in `backend/src/risk.ts` lists every tool name with its default level and a one-line description, for the settings UI. A future consequential tool (calendar write, send email) declares `consequential` there, and no setting can lower it.
- **Per-agent overrides are stricter only** (new). `agents.toolRisk` (jsonb, `{ [toolName]: level }`) holds raised levels. The effective level is the strictest of the tool's level for this input and the override. The API refuses an override below the default, and the agent has no tool that changes overrides. An agent's instructions can't affect any of this, because the level is computed in code at call time.
- **Only `consequential` needs approval** (reuses ARCHITECTURE §5). The memory flush before compaction never pauses: a gated call there is denied automatically and doesn't run. `read` runs freely. `write-local` runs freely, and is recorded as it is today: activity rows, the memory log, task history. Provider-executed tools (web search, `urlContext`) can't be gated, because the provider runs them. They are always `read` and can only be turned off as a whole with web access.
- **The pause uses the AI SDK's own approval protocol** (reuses the SDK). `runAnswer` passes `toolApproval: ({ toolCall }) => effectiveRisk(...) === 'consequential' ? 'user-approval' : undefined`. When a step ends with `tool-approval-request` parts, the answer is **paused**, not finished. To resume, `runAnswer` is called with the saved messages plus `tool-approval-response` parts. The SDK then runs approved calls, sends denied ones to the model as `execution-denied` with your reason, and continues the loop. There's no home-grown re-execution logic.
- **Paused state lives in one `paused_answers` row per paused answer** (new). It holds:
  - `id`, `agentId`, `kind` (`chat | task`), `messageId` or `taskRunId`
  - `messages` (jsonb): the full model prompt plus the answer's response messages so far, including this answer's tool results
  - `parts`: the display parts so far
  - usage and cost so far, `steps` so far
  - a snapshot of what the answer runs with: the system prompt, `provider`, `model`, `level`, `webAccess`, and the "untrusted web content seen" flag
  - `createdAt`

  An `approvals` row per gated call holds:
  - `id` (the SDK's `approvalId`), `toolCallId` (so the wrapper around `execute` can find its row), `pausedAnswerId`, `agentId`, `toolName`, `input` (jsonb)
  - `status` (`pending | approved | rejected | expired | cancelled | executing | done | failed`), `reason`
  - `createdAt`, `decidedAt`

  One step can request several approvals at once, and the answer resumes only when all of them are decided. A resume uses the snapshot, not the agent's current settings, so a model switch, an instruction change or a compaction during the wait doesn't change what the paused answer was reasoning about. Provider-specific reasoning and tool-call parts in the saved messages also need their own provider. The tools are rebuilt from the saved `kind` and ids (task, run, answer id), with the snapshot's web flag. If the snapshot's provider key is gone, the answer fails with "Can't continue: no API key for <provider>".
- **A call that might have happened is never repeated** (reuses ARCHITECTURE §2). An approved call is marked `executing` before it runs and `done` or `failed` after. If the backend dies in between, startup marks it `failed` ("interrupted; it may or may not have happened") and notifies you. The answer is closed, not resumed, so nothing is ever repeated automatically.
- **A new chat message cancels pending approvals in that agent's chat** (new). Sending a message while a chat answer is paused marks its approvals `cancelled` ("the user sent a new message") and closes the paused answer as it stands. The conversation then moves on, as when you ignore a question in a real chat. A stale approval granted hours later would act on an outdated plan. Task-run approvals aren't affected. Pending approvals expire after **24 hours** and are treated as rejected ("no answer within 24 hours"). Nothing gets approved days later out of context, and paused task runs don't pile up.

## Goals

- No consequential action runs without your explicit, informed approval, enforced in code rather than by the model.
- An answer or run waits for you without losing its place, across restarts.
- Later consequential tools (calendar, email, MCP, browser) only need to declare their level.

## Non-goals

- Any new consequential tool (calendar, email, MCP). Those are later specs that plug into this gate.
- Live streaming of an answer after it resumes. The open chat polls while an answer is working, and the result appears when it finishes.
- "Always allow this" rules, approval per argument pattern, or lowering levels. Stricter only.
- Quiet hours, or approval requests bypassing them. There are no quiet hours yet.
- Gating provider-executed tools, or browser intent declarations (ARCHITECTURE §5, with the browser).
- Durable resume of a run interrupted in the middle of a step (ARCHITECTURE §2 in general). Only the approval pause is durable.

## Design

### Risk registry — `backend/src/risk.ts` (new)

- `TOOL_RISK: Record<string, { level: Level; describe: string; risk?: (input) => Level }>` covers every Alfred tool:

  | Tool | Level |
  |---|---|
  | `fetch_page` | read |
  | `search_history` | read |
  | `list_tasks` | read |
  | `memory` | read for `view`, write-local otherwise |
  | `create_task`, `update_task`, `cancel_task` | write-local |
  | `notify_user` | write-local |

- `effectiveRisk(agent, toolName, input)` returns the strictest of the tool's level for this input and the agent's override. An unknown tool name counts as `consequential`, so a future tool forgotten in the registry fails closed.
- `summarize(toolName, input)` returns the card's plain line, e.g. `Create task "Morning news" — weekdays at 07:30`. The raw `input` is always shown in full below it.

### Pausing — `backend/src/runner.ts` and `backend/src/approvals.ts` (new)

1. **Pausing:** `runAnswer` gets `toolApproval` (above). When the stream finishes with pending `tool-approval-request` parts, the outcome is `{ paused: true, approvals: [...] }` instead of a final answer. The SDK's `response.messages` and the prompt are saved in `paused_answers`, together with the `approvals` rows.
2. **Chat:** the answer message is saved with its parts so far, plus an `approval` part per request (`{ approvalId, toolName, input, summary, status }`), and a new `messages.status` of `awaiting_approval`. The one-answer lock is released, so the chat isn't blocked while waiting.
3. **Task run:** the run is saved as `awaiting_approval` and its slot is freed. The task's next scheduled time isn't touched. A waiting run counts as running:
   - a cron task that comes due is skipped, never run twice at once
   - **Run now** returns 409
   - pausing, cancelling or deleting the task (from the panel, or by the agent's `cancel_task`/`update_task`) cancels its pending approvals and closes the run as `stopped`, so nothing runs for a task you stopped

   The run saves the inputs the scheduler needs when it ends: whether it was a scheduled run, and the task's schedule before the run. The 10-minute limit applies to each running segment, not to the time spent waiting.
4. **Notifying:** one push per paused answer: "Approval needed — <agent>: <summary>", linking to `#/approvals`.
5. **Deciding:** `POST /api/approvals/:id` with `{ approved: boolean, reason? }` sets the status. When the last pending approval of a paused answer is decided, `resume(pausedAnswerId)` runs in the background:
   - It calls `runAnswer` with the saved messages plus one `tool-approval-response` per approval.
   - The tool wrappers mark the approval `executing`, then `done` or `failed`, around the real `execute`.
   - The continuation's parts and text are appended to the same message (or task run).
   - Usage and cost are added to the saved values.
   - Status becomes done or failed, and the `paused_answers` row is deleted. If a later step needs another approval, the answer pauses again: the row is replaced with the new messages, and the new approvals get their own push.
   - The step cap counts the saved `steps`, so `stepCountIs(MAX_STEPS)` and the tool-free last step apply to the whole answer, not to each resume.
6. **Resuming under the lock:** a chat resume takes the agent's one-answer lock while it runs. A message you send during it gets 409 as usual, and so does one sent after an answer's last approval is decided but before its resume has started, so an approved action never runs after the conversation moved on. If a chat answer is already running when you approve, the approval is accepted and the resume waits for the lock.
7. **Cancelling:** a new chat message (with a chat answer paused), deleting the agent, or deleting the task marks every approval of that answer that hasn't executed yet (`pending` or `approved`) as `cancelled`. The paused answer is closed as it stands, and the row is deleted. A note such as "[The tool call create_task was cancelled while waiting for approval and did not run.]" is added to the message's content, so the model sees in later turns that it didn't happen. Expiry and rejection are visible to the model through the SDK's `execution-denied` result.
8. **Expiring:** the scheduler's 30 s loop also expires approvals older than 24 h as rejected, which resumes their answers.
9. **Startup:** only approvals that are still `pending` survive a restart. Their paused answers stay paused and can be approved as normal. An answer that was **resuming** when the backend died is never resumed again, because replaying it would repeat calls that already ran. It's found by a `paused_answers` row with no pending approvals, and closed as failed: "Interrupted by a restart while continuing". This works like task runs today, and the row is deleted. Its approvals in `executing` become `failed` ("interrupted; it may or may not have happened"), and one push tells you which action to check by hand.

### Data

- `agents.toolRisk` jsonb, default `{}`.
- `messages.status` (`done | awaiting_approval`), default `done`. `task_runs.status` gains `awaiting_approval`.
- New `paused_answers` and `approvals` tables (above), cascading with the agent.
- One migration, built in a separate worktree so the running dev backend never applies a draft (changelog `memory-and-compaction`).

### API

- `GET /api/approvals?status=pending` returns approvals across agents, newest first, with agent name, `summary`, `input`, and where the request came from (chat answer or task title).
- `POST /api/approvals/:id` with `{ approved, reason? }` returns 202. It returns 409 if the approval was already decided, cancelled or expired.
- `GET /api/tools` returns the registry: name, default level, description, and `gateable: false` for provider-executed tools.
- `PATCH /api/agents/:id` accepts `toolRisk`. It returns 400 for any level below a tool's default, or for an unknown tool.
- `GET /api/agents` adds `pendingApprovals` (count) per agent. The chat polls `GET /api/agents/:id/messages` every 2 s while its last answer is `awaiting_approval` or resuming.

### Frontend

- **Approvals inbox** (`#/approvals`): a sidebar link with a count badge. It shows one card per pending approval: agent, origin, summary, the full arguments as formatted JSON, **Approve**, and **Reject** with an optional reason. Decided approvals from the last 7 days are listed below.
- **Chat:** an `approval` part renders as the same card inside the answer. Once decided, it shows the outcome ("Approved", "Rejected: not now", "Expired", "Cancelled", "Failed: …"). While the answer resumes, it shows "Working…".
- **Settings:** a **Tool permissions** section lists the agent's tools with their default level. Each has a select that only offers that level and stricter ones. Provider web search and `urlContext` are listed too, without a select, as "run by the provider, can't require approval", so the list shows everything the agent can do.
- **Tasks panel:** a run waiting for approval shows "Waiting for approval", linking to the inbox.
- **Service worker:** the approval push opens `#/approvals`.

## Alternatives considered

- **The answer ends, and approval starts a new turn.** Simpler, with no paused state, but it splits the reasoning in two, task runs can't wait, and later multi-step browser flows would suffer.
- **Approval by asking in the chat.** The model asks and you answer in text. Not a gate: a model under prompt injection can skip asking.
- **Our own re-execution of approved calls instead of the SDK's protocol.** It duplicates what `toolApproval` and `tool-approval-response` already do, including denied-result messages for each provider.
- **The deprecated per-tool `needsApproval`.** The AI SDK v7 moved approval to the `streamText` level (`toolApproval`), which also lets the decision depend on the agent's overrides.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Multi-agent, in a separate git worktree**, never in the main checkout, because the running dev backend applies migrations on save (changelog `memory-and-compaction`).
  - **Backend** (Opus 5.5): risk registry, pause and resume in `runner.ts`, `approvals.ts`, the startup and expiry rules, the scheduler changes, the migration, the API, and tests with an injected model that requests approval.
  - **Frontend** (Sonnet 5.5), in parallel: the inbox, the chat card, Tool permissions, and the Tasks panel state, against the API shapes above.
- **Integration and live test by the lead**, on a scratch database, before anything is merged to `main`.
