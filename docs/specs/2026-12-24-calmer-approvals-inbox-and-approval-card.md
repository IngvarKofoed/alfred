# Calmer Approvals inbox and approval card

Today the Approvals inbox (`frontend/src/Approvals.tsx`) renders every request as a full
`ApprovalCard`: pending and decided ones alike, each with origin, summary, details, the raw JSON
input and a wrapping row of Approve, Reject and a reason field. On the iPhone it's hard to scan, and
the chat shows the same card. This spec takes the shape the owner picked in the mockup pass: a
**page per approval**. The inbox becomes two lists of rows, "Waiting for you" and a compact
"Decided · last 7 days". A row opens the approval on its own page at `#/approvals/<id>`, with
Approve and Reject… pinned at the bottom and rejecting as a separate step. The chat keeps an inline
card built from the same parts, and it shrinks to a row once decided. It is frontend only: no API,
push or approval-state changes.

## Outcome

**What you get:**

- An inbox you can take in at a glance. Each pending request is one row with the agent's monogram,
  what it wants to do, the agent's name, chat or task origin, and how long it has waited. Decided
  requests sit below as small rows, each with an outcome badge.
- A page per approval with the agent, the action, the details list, and the raw call behind
  "Show raw call". Approve and Reject… sit pinned at the bottom, and both fit a 390px screen.
  Reject… opens a step with an optional reason and a confirming Reject.
- The same card in the chat, headed "Needs your approval". Once decided it shrinks to a row with an
  outcome badge, and the row opens in place.

**How to verify:**

- At 390px in the installed app, open Approvals from an "Approval needed" push. The pending rows
  show agent, summary, origin and age without wrapping buttons. Tap one: its page opens. Approve
  and Reject… sit side by side at the bottom, each at least 44px tall.
- Tap Reject…, type a reason, then tap Reject. The page shows "Rejected: <reason>". Back returns
  to the inbox, where the request is now a row under "Decided" with a Rejected badge. The nav badge
  count has dropped by one.
- On a card with a details list (an email send, for example), "Show raw call" reveals the tool
  name and the JSON input, and tapping it again hides them. A pending `update_task` approval, which
  has no details, shows the raw call open from the start.
- In a chat where the agent asked for approval, the card shows "Needs your approval" with the
  details and the two buttons. After approving, it becomes a row with Running…, then Done.
- In desktop Chrome at 1280px, the inbox, the page (with a visible Back) and the chat card all work.

## Key decisions

- **A route per approval** (extends). `#/approvals/<id>` parses to
  `{ view: 'approvals', approvalId }` in `frontend/src/route.ts`, the same way `taskId` was added
  for task pages (`task-page`). So the iPhone back swipe works and a reload keeps the page.
  `isHomeRoute` and its inline copy in `index.html` need no change: `approvals` is already not
  home.
- **The page reads the inbox's lists; no per-approval endpoint** (reuses). `Approvals` keeps
  loading `pending` and `recent` every 15 s and calling `onRefresh` for the nav badge. It then
  renders either the lists or the page for the id it finds in them, as `Tasks` splits list and
  `TaskPage`. An id in neither list shows "This approval is no longer in the inbox." with a link
  back.
- **`ApprovalCard` split into shared parts** (breaking, internal). It is replaced by a few pieces
  in `ApprovalCard.tsx`:
  - `ApprovalFacts`: summary heading, details list, and the raw-call toggle.
  - `ApprovalDecision`: Approve, then the Reject… step, then the decision call. The decide, error
    and "show the server's answer until reload" logic moves here unchanged.
  - `outcomeOf(status)`: returns the label and its tone.
  - `OutcomeBadge`.

  The inbox page and the chat card are two thin compositions of these parts. `AnswerParts.tsx` is
  the only other caller; it renders in the chat and on a task run's page.
- **Reject is a deliberate second step** (new). Reject… swaps the action bar for a short step: the
  heading "Reject this request?", the line "<Agent> sees your reason and carries on without it.",
  an optional reason textarea, and Back plus a danger-filled Reject. Approve stays one tap, as
  today. The inline reason field goes away. `ApprovalDecision` takes an `agentName` prop for that
  line. The inbox page passes `a.agentName`, and `Chat` passes its agent's name through
  `AnswerParts`, because `ApprovalData` carries no agent name. `agentName` is optional on
  `AnswerParts`: a task run's page has no name to pass, so there the line reads "The agent sees
  your reason and carries on without it."
- **Raw call behind a toggle, closed only when there are details** (extends). When an approval has
  a details list from the connector's own `describeCall()` lookup, the facts are on the card, so
  the raw call starts closed behind "Show raw call". Calls without a card have no details: their
  summary comes from `summarize()` in `backend/src/risk.ts` (and `summarizeWorkspace` or
  `summarizeBrowser`), built from the model's own clipped input. Examples are `update_task`,
  `create_task`, and a tool raised to consequential. For those, the raw call shows open while
  pending, so Approve never sits on a card that hides what it approves (ARCHITECTURE §5). Once
  decided, every card has it closed. It is prefixed with the tool name, and the toggle is per
  card, not remembered.
- **Outcome tones and one new colour token** (extends). Approved and Done are `ok`, with a check
  icon. Rejected, Failed and Refused are `bad`, with a cross. Running… is `live`, in brass. Expired
  and Cancelled are neutral. The palette has no green, so this adds `--ok` (and `--ok-soft`) to
  the inline palette in `index.html` next to `--danger`. Every other tint uses existing tokens.
- **Relative age** (new). A small `ago(iso)` helper in `format.ts` returns "3 min", "1 h",
  "Yesterday" or a date. Pending rows show it from `createdAt` and decided rows from `decidedAt`.
  The page shows the full `dateTime` as the age's `title`.

## Goals

- Pending requests stand out, and decided ones stay compact but keep their outcome.
- Agent, action and age can be read at a glance on a phone.
- Deciding needs no horizontal wrapping at 390px, and every target is at least `--tap` (44px).
- Everything that works today still works: the 15 s refresh, the nav badge, chat or task origin,
  outcome text with reasons, and errors.

## Non-goals

- Backend, API or push changes. The push still opens `#/approvals`, not a specific approval.
- New approval states, bulk approve, or changing `describeCall` output or risk levels.
- Other views' button rows.

## Design

### Inbox (`#/approvals`)

The header is unchanged ("Approvals"). The content column uses the existing `.tasks` width.

- **"Waiting for you"** is a section label with the pending count as the `count hot` pill. Then
  come the pending rows, oldest first. The API returns newest first, so the frontend sorts pending
  by `createdAt` ascending. Each row is one link to
  `#/approvals/<id>`, a panel with a brass border and a brass left edge. It holds:
  - the agent's `Monogram` (`sm`);
  - the summary in `--font-name`, clamped to two lines;
  - a muted line "**<Agent>** · in chat" or "**<Agent>** · task: <title>";
  - on the right, the age and a chevron.

  With nothing pending, the existing "Nothing is waiting for your approval." shows instead.
- **"Decided · last 7 days"** is one bordered list of 56px rows. Each row holds an `xs` monogram,
  the summary on one line with ellipsis, a muted "<Agent> · <origin> · <age>", the outcome badge and
  a chevron. Rows run newest decided first: the frontend sorts by `decidedAt` descending, since
  the API sorts by `createdAt`. A row is a link to its page. The heading is hidden when the list is empty.

Rows are links, not buttons with nested links. The "in chat" link moves onto the page.

### Approval page (`#/approvals/<id>`)

The header is the plain header titled "Approval". `PlainHeader` gets an optional `back` href, here
`#/approvals`, and on this page Back shows on desktop too, since there is no list beside it. The
scrolling body holds:

1. **Who:** monogram, agent name, and origin. "in chat" links to `#/a/<agentId>`. A task origin
   links to `#/a/<agentId>/tasks/<taskId>`. The right side shows the age while pending and the
   outcome badge once decided.
2. **What:** the summary as the page heading.
3. **Outcome banner** (decided only), as in `outcomeOf`: "**Rejected**: reason · <age>". It is
   tinted by tone.
4. **Facts:** the details list, then "Show raw call". It starts open when a pending approval
   has no details, as in Key decisions. A long value (a multi-line body) drops below
   its key at full width instead of squeezing into the grid's second column.

While the approval is pending, an **action bar** is pinned below the scroll area. It has a top
border, a `--bg` fill and bottom padding of `env(safe-area-inset-bottom)` for the home indicator.
It holds Reject… and Approve (primary), each half the width and at least `--tap` tall. The reject
step replaces the bar's contents, and the reason textarea gets focus. After a decision the page
stays put. It shows the server's answer at once, then the reloaded state (Running… → Done), and
the action bar goes away. A failed decide shows its error inside the bar, above the buttons.

### Chat card (`AnswerParts.tsx`)

- **Pending:** a panel with a brass border holds a brass kicker with the shield icon and "Needs
  your approval". There is no agent line and no age, because `ApprovalData` carries no time and
  the API doesn't change. Below come `ApprovalFacts` and `ApprovalDecision` inline. In the chat the
  buttons sit at the card's bottom rather than in a pinned bar, with the same 50/50 layout and the
  same reject step.
- **Decided:** a single row with the summary, the outcome badge and a chevron. Tapping it opens it
  in place, showing the outcome line, the details and the raw-call toggle. `onDecided` keeps
  working as today, so the answer resumes.

### Styles

The old card classes go: `.approval-actions` and `.approval pre`. In `styles.css` they are replaced
by `ap-*` classes for the card parts, plus `.prow`, `.drow`, `.badge` tones, `.actionbar` and
`.outcome-banner`. All of these use the night-butler tokens (`--panel`, `--panel-2`, `--border`,
`--accent`, `--danger`, `--r-sm`, `--r-md`, `--tap`, `--font-name`). The shared
`.approval-details, .connector-details` grid rule stays for the connector settings. The mockup's
CSS (`docs/mockups/make-approvals-page-better-11ec14/styles.css`, not committed) is the reference
for these rules. The builder copies values from it; it isn't imported.

## Open questions

- **Q:** When there's exactly one pending approval, should `#/approvals` open its page directly, so
  a push lands one tap closer? **Default:** no. The inbox stays the landing place. The push URL is
  out of scope, and auto-opening would make Back loop.
- **Q:** After deciding on a page, stay there or return to the inbox? **Default:** stay. The owner
  sees Running… turn into Done or Failed, and Back is one tap.
- **Q:** Should the chat's decided row also link to the approval's page? **Default:** no. It opens
  in place, which keeps the reader in the conversation.

## Alternatives considered

- **Shape A, tidy cards in place:** pending ones as full cards, decided ones folded into a compact
  list. **Shape C, rows that open in place.** The owner picked B in the mockup pass. A page gives
  the pinned action bar room, and it gives Back a meaning.
- **Raw call closed everywhere**, with ARCHITECTURE §5 amended to "one tap away". **Always open
  while pending.** **Backend-built details for card-less tools.** All rejected for the raw call
  that opens only when there are no details. The first hides real arguments on card-less calls,
  the second brings back the noise, and the third breaks frontend-only.
- **A per-approval API endpoint for the page.** Rejected. The 7-day `recent` list already covers
  every id the inbox links to, and the brief rules out API changes.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Single agent, Opus 5.5.** About six frontend files on one thread: `route.ts` (and its test),
  `format.ts`, `ApprovalCard.tsx`, `Approvals.tsx`, `AnswerParts.tsx`, `App.tsx` and `styles.css`.
  The inbox page and the chat card both compose the new card parts, so they can't be built apart
  without first settling those parts, and that is most of the work.

## Amendments

- 2026-12-24: The reject step on a task run's page says "The agent" instead of a name. That page also renders approvals and has no agent name to pass.
