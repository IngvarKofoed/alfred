# Tool risk levels and durable approvals

Every tool call now has a risk level (`read`, `write-local`, `consequential`), declared per tool and per action in `backend/src/risk.ts`, and each agent can only make levels stricter (`agents.toolRisk`). A `consequential` call pauses its chat answer or task run durably in Postgres and sends an "Approval needed" push. You decide in the chat card or the Approvals inbox, and the same answer continues: approved calls run, rejected ones reach the model as denied. No current tool is consequential by default; this is the gate later tools (calendar, email, MCP, browser) plug into. Spec: `docs/specs/2026-12-22-tool-risk-and-approvals.md`.

## Detail
- **Mechanism:** the pause uses the AI SDK v7's own protocol: `toolApproval` on `streamText`, `tool-approval-request`, then `tool-approval-response` on resume. The per-tool `needsApproval` is deprecated in v7, and home-grown re-execution was rejected.
- **No replay after a restart:** only `pending` approvals survive a restart. An answer that was resuming when the backend died is closed as "interrupted by restart". Replaying it would repeat calls that already ran. A call caught mid-execution becomes `failed` ("may or may not have happened") with a "Check this action" push. Revisits ARCHITECTURE §2 durability for this one case only.
- **Snapshot:** a paused answer resumes with what it had when it paused: system prompt, provider, model, level and the web-content flag. Provider-specific parts in the saved messages need their provider. The agent's current `toolRisk` is applied at resume, so raising a level during the wait takes effect.
- **Cancelling:** a new chat message cancels the paused chat answer's approvals, including approved-but-not-run ones. A note in the model-facing content says the call didn't run. Approvals expire after 24 h as rejected.
- **Task runs:** a waiting run counts as running. Run now gets 409, a due cron time is skipped, and pause, cancel or delete close it as `stopped`. It frees its run slot while waiting.
- **Fail-closed and edge rules:**
  - an unknown tool name counts as `consequential`
  - provider-executed web search and `urlContext` can't be gated and show as such
  - the memory flush never pauses; gated calls there are denied
- **Process:** built in a separate git worktree. The user's running dev backend applies migrations on save, and must never be stopped (see changelog `memory-and-compaction`).
- **Verified:** live on scratch databases with Gemini 4 Hydrogen: pause, approve and continue, reject, approve after a restart, and a task run waiting and finishing. 19 tests cover the rest: expiry, cancel by new message, several approvals in one step, the step cap across resumes, startup recovery, and the snapshot. Not verified: the inbox and cards in a browser, push delivery to a device, and other providers.
- **Resumed chat answers aren't streamed:** the chat polls every 2 s while an answer waits or resumes.
- Review fixes (races between deciding, stopping, restarting and resuming):
  - a chat can no longer get stuck in `resuming`
  - a restart no longer cancels a task run whose approvals were decided but which was waiting for a free slot
  - a run is marked `awaiting_approval` in the same transaction as its pause
  - a discarded `stopTask` promise is caught, so a database error there can't end the process
  - a task stop and a resume can't overtake each other: the resume takes the run only while its paused row exists, in one UPDATE; the stop marks the run first and aborts a resume that already started

  There are no dedicated tests for these races yet.
