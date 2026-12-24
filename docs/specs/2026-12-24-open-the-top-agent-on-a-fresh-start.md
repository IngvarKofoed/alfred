# Open the top agent on a fresh start

In the installed app, a fresh start lands on the chat of the first agent in the sidebar instead of
the agent list or whatever view was last open. A fresh start is a cold start (the app was killed),
a return after 5 minutes or more in the background, or 5 minutes without input. Opening from a
push notification still goes where the push points, and desktop tabs, an installed desktop app
and the plain website are unchanged. It is all in the web app: a small module keeps one "last active" clock and moves the
route with `location.replace`, and the service worker marks the windows it opens for a push.

## Outcome

**What you get:**

- Opening the installed app after it was killed shows the first agent's chat straight away, not
  the agent list.
- Coming back to the installed app after 5 minutes or more away, or leaving it untouched for 5
  minutes, shows that chat too, from any view (Browser, Settings, another agent, Usage…).
- Coming back sooner leaves you where you were; tapping a push still opens what it links to.

**How to verify:**

- On the phone, open another agent's Tasks view, kill the app, reopen it from the home screen:
  the first agent's chat shows, and Back doesn't lead to the agent list.
- Open the Browser view, lock the phone for 6 minutes, unlock: the first agent's chat shows. Do
  the same for 1 minute: the Browser view is still there.
- Leave the app open on Usage, untouched: within 5 and a half minutes (the check runs every 30 s)
  it switches to the first agent's chat.
- Kill the app, then tap an approval push: the approval opens, not the chat. With the app in the
  background for 6 minutes, tap an agent push: that agent opens.
- In a desktop browser tab, or Alfred installed as a desktop app window, reload on `#/usage` and
  wait 5 minutes: still Usage. With no agents, the installed app opens on the empty list as today.
- Give the first agent an unread message, leave the app on Usage until the idle reset opens its
  chat, and don't touch it: the unread dot and the icon number stay until you touch the screen or
  come back to the app.

## Key decisions

- **Installed phone app only, detected in the page** (reuses). Active only when
  `matchMedia('(display-mode: standalone) and (pointer: coarse)')` matches or `navigator.standalone`
  is true (iOS), the same media query `styles.css` already uses for the phone app. A desktop
  browser tab, an installed desktop app window or the plain site never moves.
- **No "seen" after an idle reset until you're back** (extends). App.tsx marks an open, visible
  chat seen (`openChat` → `markSeen`). After an idle-while-visible reset, that waits for the next
  input or the next return to visible, so a phone left on the table doesn't clear the first
  agent's unread dot and icon number with nobody looking.
- **One "last active" clock** (new). `freshStart.ts` keeps `lastActive`, set on input
  (`pointerdown`, `keydown`, `wheel`, and `scroll` only within 3 s of one of those, in the capture
  phase on `window`), when the page
  becomes hidden, and when a push navigates. Returning to a visible page, or a 30 s check while
  visible, compares `now − lastActive` with 5 minutes. One clock covers background, idle and the
  push race below.
- **Cold start is any fresh document load that isn't a reload** (new). On load the module resets
  unless the window was opened for a push or the navigation type is `reload` with `lastActive`
  under 5 minutes old. `lastActive` is in `localStorage` (`alfred.lastActive`) so that check works
  across loads. Killing and reopening within 5 minutes still resets, as the brief asks.
- **Service worker marks push-opened windows** (extends). `sw.js`'s `notificationclick` opens
  `/?push#<hash>` instead of the bare URL when no window is open; the page drops `?push` with
  `history.replaceState` and skips the cold-start reset. With an open window, the existing
  `navigate` message stays and also stamps `lastActive`, so the reset either ran before it (and
  the push then wins) or is skipped after it.
- **Replace, don't push, the route** (new). The reset uses `location.replace('#/a/<id>')`, so Back
  doesn't return to the view you'd left. Everything else in the app keeps `location.hash =`.
- **Top agent is `agents[0]`** (reuses). The list from `GET /api/agents` is ordered by
  `createdAt` (`backend/src/server.ts`), which is the sidebar order. No backend change.

## Goals

- Land on the agent you almost always want without a tap, in the installed app on the phone.
- Never override where a push notification points.

## Non-goals

- Changing the order of the agent list, or a setting for the start agent or the threshold.
- Any change for desktop tabs, an installed desktop app, the non-installed site, or the backend.

## Design

### `frontend/src/freshStart.ts`

A pure decision function plus a hook, so the rules are testable without a DOM:

```ts
const FRESH_AFTER = 5 * 60_000;
export function isFresh(now: number, lastActive: number | undefined): boolean; // no stamp → fresh
export function useFreshStart(agents: Agent[] | undefined): void;
```

`useFreshStart` does nothing unless the page is the installed phone app (standalone with a coarse
pointer). It:

1. **On load**, before the first render with agents, decides `resetOnLoad`: false if the URL
   carries `?push` (then strips it), false if the navigation entry's type is `reload` and
   `!isFresh(now, lastActive)`, else true.
2. **When `agents` first arrives** and `resetOnLoad` holds and the list isn't empty, calls
   `location.replace('#/a/' + agents[0].id)`. App renders "Loading…" until the list arrives, so the
   list doesn't flash; the implementer makes sure the first render with agents already uses the new
   route (e.g. read `location.hash` again in the same update rather than waiting for `hashchange`).
3. **Tracks activity**: input listeners and `visibilitychange` → hidden stamp `lastActive` (written
   to `localStorage`, throttled to once every few seconds for input).
4. **On return** (`visibilitychange` → visible) and **every 30 s while visible**: if
   `isFresh(now, lastActive)` and there is an agent, reset to its chat and stamp `lastActive`.
   Already on `#/a/<first>` (its chat) is a no-op. An idle reset (the 30 s check, not a return)
   also sets a `holdSeen` flag that `useFreshStart` returns; App leaves `openChat` undefined while
   it is set, so `markSeen` doesn't run and the badge counts that agent as unread. The next input
   or return to visible clears it, and the chat is marked seen as today.

`main.tsx`'s service-worker `navigate` handler calls an exported `markActive()` before setting the
hash. App calls `useFreshStart(agents)` next to `useRefresh`.

### `frontend/public/sw.js`

In `notificationclick`, the `openWindow` branch builds `new URL(url, self.location.origin)`, sets
the `push` search param and opens that. The postMessage branch is unchanged. The backend serves
`/` with a query string like `/`, so nothing else changes.

### Interplay with the Browser view

A reset from the Browser view is an ordinary navigation away: its VNC socket closes and the
backend returns control 30 s later (`leaving-the-browser-view-returns-control`). Holding control
with 5 minutes of no input in the web app is already close to the 10-minute lease timeout, and
the brief asks for every view, so the Browser view gets no exception.

The idle reset fires in every view, also while you're only watching (the agent working in the
Browser view, a long answer coming in), and unsaved text there is lost: the chat draft and the
settings and New agent forms are component state. The owner chose this: 5 untouched minutes
means the phone was put down.

## Open questions

- **Q:** iOS sometimes discards a backgrounded PWA's page and reloads it on return. If that load
  reports `navigate`, a return after 1 minute would reset. **Default:** accept it; reloads report
  `reload` where the platform says so, and `lastActive` then keeps you in place. Revisit if it
  happens in practice.
- **Q:** Does scrolling count as input? **Default:** yes; reading a long answer by scrolling is
  use, and shouldn't be yanked away.

## Alternatives considered

- **Every installed app, desktop windows included.** Rejected by the owner: phone only.
- **Exempt the Browser view from the idle reset, spare unsaved text, or drop the idle timer.**
  Rejected by the owner: every view resets after 5 minutes without input.
- **Mark the chat seen after an idle reset, or only arm the reset for the next return.** Rejected
  by the owner: the reset happens on time, and seen waits for you.
- **Treat any non-empty hash on a cold start as a push target**, without marking in `sw.js`.
  Rejected: a platform that restores the last URL would then never reset, and the marker is one
  line.
- **Only check idle when the app comes back**, not on a timer. Rejected: a phone left unlocked on
  the table never "comes back", and the next tap would be swallowed by a navigation.
- **`sessionStorage` to tell a kill from a background return.** Rejected: its lifetime across an
  iOS page discard isn't reliable; the navigation type and a stored clock are explicit.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Single agent, Sonnet 5.5.** Four small frontend files on one code path (`freshStart.ts` and
  its test, `App.tsx`, `main.tsx`, `sw.js`) plus the changelog entry; the rules are settled here
  and nothing splits off cleanly.

## Amendments
- 2026-12-24: A scroll counts as input only within 3 s of a touch, key or wheel. The chat scrolls itself while an answer streams, which would otherwise keep the app "active" and mark the chat seen.
