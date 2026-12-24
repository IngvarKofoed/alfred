# Approvals inbox as rows, with a page per approval

The Approvals inbox is now two lists of rows, "Waiting for you" (oldest first, with the age) and
"Decided · last 7 days" (newest decision first, with an outcome badge). A row opens the approval on
its own page at `#/approvals/<id>`, with Approve and Reject… pinned at the bottom. Rejecting is a
second step with an optional reason. In the chat the same parts form a "Needs your approval" card
that shrinks to an outcome row once decided. Spec:
[calmer approvals inbox](../specs/2026-12-24-calmer-approvals-inbox-and-approval-card.md).

## Detail
- `ApprovalCard` is gone: `ApprovalCard.tsx` now exports `ApprovalFacts`, `ApprovalDecision` and
  `OutcomeBadge`. The page and the chat card compose them, as `task-page` split the task list
  from `TaskPage`.
- The raw call (tool name plus JSON input) starts open only for a pending approval without a
  details list (`update_task`, `create_task`, a tool raised to consequential), whose summary is built
  from the model's own input, so Approve never sits on a card that hides what it approves
  (ARCHITECTURE §5). With details, and once decided, it starts closed behind "Show raw call".
- `outcomeOf`, `rawOpenAtStart` and the two sorts live in `frontend/src/approvals.ts`, a pure
  module, not in `ApprovalCard.tsx` as the spec put it, so the tsx test runner can test them.
- Flagged screener approvals (`screening-experiment`, which the spec predates) keep their own body
  inside `ApprovalFacts`, with no raw-call toggle. Their decision keeps the hint above the
  buttons, and the reject step says "<agent> gets a note that you withheld the text."
- Task-run pages render approvals through `AnswerParts` too. They don't pass the agent's name, so
  the reject step there reads "The agent sees your reason…".
- No per-approval endpoint: the page reads the inbox's `pending` and `recent` lists. An id in
  neither shows "This approval is no longer in the inbox." The push still opens `#/approvals`.
- Adds `--ok`, `--ok-soft` and `--danger-soft` to the inline palette in `index.html`. `--ok` was
  already used by the screening styles without being defined.
- Verified in headless Chrome at 390px and 1280px against a copy of the dev database, with pending
  approvals mocked at the network layer: inbox rows, the page with Approve and Reject… at 44px side
  by side, the reject step with a reason ("Rejected: not now"), the row moving under Decided, the raw
  toggle on an email card and open-at-start on `update_task`, an unknown id, the chat card turning
  into a Running… then Done row, and a flagged card rejecting. Not covered: a real push, the
  installed iOS app's safe-area padding, the nav badge count dropping against a real backend.
