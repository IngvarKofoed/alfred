# Calmer task cards in the Tasks view

Each task card in an agent's Tasks view ends in a wrapping row of up to seven equal-weight
buttons (Show details, Show runs, Pause/Resume, Run now, Cancel, Unlock, Delete). On a 390px
iPhone they wrap onto two or three rows, nothing stands out, and Delete sits next to Run now.
This change takes every button off the card. The card becomes one tap target that opens a
**task page** at `#/a/<agentId>/tasks/<taskId>`, which replaces the list inside the agent's
Tasks view. The page puts the everyday actions (Run now, Pause/Resume) at the top, Runs and
Details behind a switch, and the actions that are hard to take back (Unlock, Cancel, Delete)
in a separate "Manage" list at the bottom. This is shape A from the mockup pass; the owner
picked it over an overflow menu and a card that expands on tap. Frontend only.

## Outcome

**What you get:**

- At 390px, a Tasks list of calm cards: title, badges, schedule, next and last run, and a ›
  at the end. No buttons on the card.
- Tapping a card opens that task's own page, with Run now and Pause/Resume at the top, a
  Runs | Details switch, and a Manage list (Unlock, Cancel task, Delete task) at the bottom.
- The phone's back gesture, the browser's Back button and the page's "‹ Tasks" link all
  return to the list. A task page's address can be reloaded or bookmarked.

**How to verify:**

- Open an agent with a few tasks on an iPhone (or a 390px window): no card shows a button,
  and each card is one tap target at least 44px tall.
- Open a task: Run now starts a run, and is greyed out while it runs or waits for approval.
  Pause turns into Resume. Show older runs still loads older runs. Details shows the same
  instructions, notes and memory as before.
- Delete task, Cancel task and Unlock each ask with today's confirm text. Deleting returns
  to the list. Cancelling moves the task into Finished (n) and its page stays open.
- With a run in progress, the task page updates without a reload, as the list does today.
  A failed task shows its error on both the card and the page. The cost line and the
  "model can't run tasks" notice still head the list, and that notice also shows on the task
  page next to Run now.
- Make Delete fail (e.g. with the backend stopped, or a failed delete request): the error
  appears inside the Manage list, next to Delete.

## Key decisions

- **A route per task page** (extends). `parseRoute` in `App.tsx` reads a fourth hash segment,
  `#/a/<id>/tasks/<taskId>`, and the route carries an optional `taskId`. A route rather than
  component state, so the iPhone back swipe and Back return to the list, and a reload keeps
  the page. `view` stays `'tasks'`, so `agentViews`, the tabs, the view menu and the header
  need no change.
- **The page reads the same task list** (reuses). `Tasks` gets `taskId` and finds the task in
  the `list` that `useTasks` already loads and refreshes. No new endpoint and no per-task
  fetch. The 5-second polling stays in `Tasks`, above the list/page split, so it covers both.
- **The card is a link** (diverges). `TaskCard` becomes a single `<a className="task">`. The
  app's cards so far are `<section>`s with buttons inside. A link can't hold another link, so
  "Waiting for approval" on the card is plain text. On the task page it stays a link to
  `#/approvals`.
- **Manage list for the hard-to-undo actions** (new). Unlock, Cancel task and Delete task are
  full-width rows, each with one line of explanation, under a small "MANAGE" heading at the
  bottom of the page. Delete is red. They keep the native `confirm()` prompts with today's
  wording. No other view uses this pattern yet; Settings' Computer and Browser rows are out of
  scope.
- **Runs | Details switch** (reuses). Uses the `.range` segmented control from `Usage.tsx`
  (`role="tablist"`). It opens on Runs and isn't remembered between visits. The existing
  `Runs` and `Details` components move over unchanged.
- **Shorter locked badge** (extends). The card's badge reads "Locked down" with a lock icon.
  The full reason goes in the badge's `title` and in the red-tinted note on the task page.
- **No new dependency.** Icons come from `icons.tsx` (`ChevronIcon`, plus a lock icon added
  in the same `icon()` pattern if none fits). Styles use the night butler tokens (`--panel`,
  `--border`, `--danger`, `--r-md`, `--font-name`, `--tap`).

## Goals

- Nothing on the card competes with the task itself at phone width.
- Everyday actions are one tap from the page. Destructive ones are set apart and confirmed.
- Every action that exists today stays reachable, with the same rules for when it appears.

## Non-goals

- Button rows in other views (Settings' Computer and Browser sections, Memory).
- New task actions, or editing a task's instructions, notes or schedule.
- Backend or API changes.
- Changing what Details and the run history show.

## Design

### List

`Tasks` keeps its header: the cost line, the "can't run tasks" notice and errors. Then come
the current tasks (active, paused) as cards, then the closed `Finished (n)` `<details>`
group, whose cards open the same kind of page.

A card is an `<a href="#/a/<agentId>/tasks/<taskId>">` with:

- a head row: the title in `--font-name`, then the badges (Locked down if `privateNotes`, and
  the status badge, or `running` while a run is in progress)
- the info lines: the schedule text, "Next run …" (active tasks only), and "Last run …",
  "Waiting for approval" or "Not run yet". These stack on the phone and sit on one line from
  720px up.
- the run error, when the task has failed
- a muted › (`ChevronIcon`) on the right, vertically centred

The whole card is the tap target: at least `--tap` tall, with a hover and `:focus-visible`
state, and no underline on its text.

### Task page

When `taskId` is set, `Tasks` renders `TaskPage` in place of the list, in the same scroll
container under the same agent header. From the top:

1. A "‹ Tasks" link to `#/a/<agentId>/tasks`.
2. The title (larger, `--font-name`), the badges and the info lines as on the card, with
   "Waiting for approval" as a link here. The run error, when the task has failed.
3. For a locked task, today's `.task-locked` explanation in a red-tinted box.
4. Run now and Pause/Resume side by side, each `--tap` tall and half the width on the phone.
   Each one appears under today's rule: Pause/Resume for active or paused tasks; Run now for
   those, or a failed one-off. Run now is disabled while a run is in progress or waiting for
   approval. Both are disabled while an action is in flight.
5. The Runs | Details switch, then the chosen panel: `Runs` (ending with Show older runs) or
   `Details`.
6. The Manage list:
   - **Unlock**, only when `privateNotes`: "Runs get web access back and start with a fresh
     history."
   - **Cancel task**, only for active or paused tasks: "No more runs. Only the agent can start
     it again."
   - **Delete task** (red): "Removes the task and its run history."

All actions go through the existing `act()` wrapper, moved into `TaskPage`. It gives a 409 the
friendly text and calls `reload()` afterwards. An action's error appears next to the control
that triggered it: under Run now and Pause/Resume for those two, and inside the Manage list for
Unlock, Cancel and Delete. That way a failed Delete at the bottom of a long run history isn't
reported off-screen. After a successful delete the page navigates with
`location.replace('#/a/<agentId>/tasks')` before the `reload()`, not after it. The replace
swaps out the deleted task's history entry, so Back goes to wherever you were before the task
page, and the page never flashes "This task no longer exists." Cancel leaves the page open,
now showing the cancelled status, with no Run now, Pause or Cancel.

The task page also shows the `error` from `useTasks` under the "‹ Tasks" link, so a failed
reload or 5-second poll isn't silent while the status and runs go stale. It shows the "can't
run tasks" notice next to Run now. Only the cost line stays list-only.

### Missing tasks

If `taskId` doesn't match any task in a loaded list (the agent deleted it, or an old link),
the page shows "This task no longer exists." and the "‹ Tasks" link. While the list is still
loading it shows "Loading…" as the list does.

### Files

`App.tsx` (route parsing, passing `taskId`), `Tasks.tsx` (card, `TaskPage`, Manage list),
`styles.css` (card-as-link, page, Manage list; the `.task-actions` rules no longer used by
Tasks are left alone if other views share them), possibly `icons.tsx`, and a changelog entry
`docs/changelog/2026-12-24-task-page.md`. The mockup in
`docs/mockups/tasks-page-and-buttons-1de51e/` is a visual reference for the build only and
isn't committed.

## Open questions

- **Q:** Should the task page scroll to the top on open, or keep the list's scroll position?
  **Default:** scroll to the top on open. Back to the list starts at the top too; restoring
  the list's position isn't worth the code for lists this short (at most 20 tasks).
- **Q:** On desktop, should the task page keep the 852px content width? **Default:** yes, the
  same column as the list.

## Alternatives considered

- **Overflow menu (⋯ on each card, a bottom sheet on the phone).** It keeps one button on
  every card, and details and runs still open inside the card, so long run histories make the
  list long again. The owner picked A.
- **Tap to expand in place.** Calm when closed, but an opened card with runs pushes the
  other tasks off screen, and Back can't close it. The owner picked A.
- **Task page as component state instead of a route.** Less code, but the iPhone back swipe
  would leave the agent, and a reload would lose the page.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Single agent, Sonnet 5.5.** Three frontend files on one code path (`App.tsx` route,
  `Tasks.tsx`, `styles.css`), with the logic moving over unchanged. The design calls are
  settled here and in the mockup, so there's little left to interpret, and no chunk would
  stand alone without re-reading `Tasks.tsx`.

## Amendments

- 2026-12-24: How to verify's Delete-error check now makes Delete fail by stopping the backend or failing the request, not "while a run is busy". The backend allows deleting a task during a busy run, so that precondition gives no error.
