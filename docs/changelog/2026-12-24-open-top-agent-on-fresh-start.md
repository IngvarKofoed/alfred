# Installed phone app opens the first agent's chat on a fresh start

The installed phone app now lands on the first agent's chat after a cold start, after 5 minutes or
more in the background, and after 5 minutes without input, from any view. Coming back sooner leaves
you where you were. Push notifications still open what they link to. Desktop tabs, installed
desktop windows and the plain site are unchanged.

## Detail
- Spec: `docs/specs/2026-12-24-open-the-top-agent-on-a-fresh-start.md`. Code is `frontend/src/freshStart.ts`:
  one `lastActive` clock (memory plus `localStorage` `alfred.lastActive`), reset with
  `location.replace` so Back doesn't lead to the old view. `sw.js` opens `/?push#...` when no window
  is open; the page strips `?push` and skips the load reset.
- `holdSeen`: after an idle reset (the 30 s check) the chat isn't marked seen until the next input or
  return to visible, so a phone left on the table keeps the unread dot and icon number. A reset on
  return does not hold seen.
- Rejected: desktop windows too, `sessionStorage` to tell kill from background (unreliable across
  iOS page discards), treating any non-empty hash on a cold start as a push target (a platform that
  restores the last URL would never reset), and checking idle only on return (a phone left
  unlocked never "returns").
- Scroll counts as input only within 3 s of a touch, wheel or key (momentum). The chat scrolls
  itself while an answer streams; counting that would block the idle reset during a long answer
  and clear `holdSeen` (marking the chat seen) as soon as a message arrived.
- Open question: if iOS discards a backgrounded page and the reload reports `navigate`, a return
  after 1 minute resets. Accepted for now.
- Interplay with `leaving-the-browser-view-returns-control`: a reset out of the Browser view is an
  ordinary navigation away, so control returns 30 s later. The Browser view gets no exception.
- Unsaved drafts (chat input, settings and New agent forms) are lost on an idle reset, by design.
- Not verified: real-device behaviour (kill and reopen, lock for 6 minutes versus 1, push taps with
  the app killed and in the background). Only the decision functions are unit tested.
