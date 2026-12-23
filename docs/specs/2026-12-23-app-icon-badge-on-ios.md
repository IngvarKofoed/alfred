# App icon badge on iOS

Alfred's home-screen icon on the iPhone shows a number: agents with unread
messages, plus pending approvals, plus open browser takeover requests. Every Web Push carries the current count and
the service worker sets it with the Badging API, so the number is right while
the app is closed; the open app sets it again whenever it loads the agent list.
For the count to be computable on the server, when each chat was last seen
moves from each browser's localStorage to a `seen_at` column on `agents`, and
the sidebar's unread dots read the same state.

## Outcome

**What you get:**

- On an iPhone with Alfred added to the home screen and notifications allowed,
  Alfred's icon carries a red number: agents with unread messages, plus pending
  approvals, plus agents waiting for you to take over their browser. It
  disappears at zero.
- Every push sets the number even when the app is closed. Task results,
  approval requests and takeover requests raise it; reconnect notices and
  "Check this action" carry the current number without adding to it.
- Opening a chat, answering an approval or returning browser control updates
  the number at once.
- A chat counts as read only while it's on screen: a chat left open in a
  hidden tab or a backgrounded app still turns unread when a message arrives.
- Reading a chat on the laptop clears it for the phone too: the phone's dot and
  number follow at its next push or app open.

**How to verify:**

- With the app closed on the phone, have a scheduled task call `notify_user`:
  the push arrives and the icon shows 1. A second agent's notify makes it 2.
- Open one of those chats on the phone and go back to the home screen: the icon
  shows 1.
- Leave the phone app on agent A's chat, go to the home screen, and have A's
  task notify: the icon goes up by one and A has a dot when you come back,
  which clears once the chat is showing.
- Have an agent call `browser_request_takeover` with the app closed: the number
  goes up by one. Take control and return it: it goes down by one.
- Trigger an approval request with the app closed: the number goes up by one.
  Approve it in the app: it goes down by one straight away.
- Open the remaining unread chat on the laptop, then open the app on the phone:
  that agent has no dot and the icon has no number.
- In a desktop browser without the Badging API, the app works as before, with
  no errors in the console.

## Key decisions

- **Seen state on the server** (diverges). `agents.seen_at` (timestamptz,
  nullable) replaces `frontend/src/unread.ts`'s localStorage keys. The service
  worker can't read localStorage and the backend can't count what it can't see;
  one shared value also makes reading on one device count everywhere.
- **Count computed at send time in `sendPush`** (extends). `sendPush` in
  `backend/src/notify.ts` adds `badgeCount` to every payload, so all five
  existing callers carry it without changes, and the count includes the
  message or approval that triggered the push (both are inserted before
  `sendPush` is called). An open takeover request is counted from the
  in-memory lease (below), which is set before its push.
- **Service worker sets the badge from the push** (extends). `push` handler in
  `frontend/public/sw.js` calls `navigator.setAppBadge(n)` / `clearAppBadge()`
  alongside `showNotification`. No new pushes are sent just to update the badge:
  iOS requires every push to show a notification, and the brief rules silent
  pushes out.
- **The app sets the badge from `/api/agents`** (reuses). The agent list already
  carries `pendingApprovals` per agent and is reloaded on push, focus, a 60 s
  timer, a finished answer and a decided approval (`useRefresh`, `onAnswered`,
  `Approvals`' `onRefresh`). Each load now also sets the badge, so there is no
  separate badge endpoint or polling.
- **Unread means a newer assistant message** (diverges). An agent is unread when
  its newest *assistant* message is later than `seen_at`. Today's dot compares
  against the newest message of any role; a message the user wrote (or
  "I've returned control of the browser.") is never new to them.
- **Open means visible** (diverges). A chat counts as open, for marking it seen
  and for leaving it out of the dot and badge, only while
  `document.visibilityState === 'visible'`. With shared seen state, a hidden
  tab or a backgrounded app reloading on a push would otherwise mark the new
  message read on every device.
- **Takeover requests counted from the lease** (extends). An agent whose
  `leases.current.takeoverRequested(agentId)` is true adds one to the count.
  The request already lives in `backend/src/browser/lease.ts` from
  `browser_request_takeover` until the user takes and returns control (or the
  browser is reset or deleted); it's in memory, so like the lease it's gone
  after a restart.
- **Seen is set from server time** (diverges). `POST /api/agents/:id/seen` sets
  `seen_at = now()` in the database, replacing the client-clock workaround in
  `markOpened`. Message `created_at` uses the same clock.
- **No new dependency.** The Badging API is a browser API; feature-detected, so
  browsers without it do nothing.

## Goals

- See at a glance on the home screen that Alfred has something for you.
- One notion of "unread" across devices, for the badge and the sidebar dots.

## Non-goals

- Badges in browsers without the Badging API.
- Silent or extra pushes to keep the badge exact; a chat answer that sends no
  push, an approval that expires, or a backend restart dropping a takeover
  request leaves the closed app's number stale until the next push or app open.
- Counting individual unread messages.
- Quiet hours or new notification types.

## Design

### Data

Migration `0011_seen_at.sql`: `ALTER TABLE agents ADD COLUMN seen_at
timestamptz; UPDATE agents SET seen_at = now();`. Setting existing agents to
now means nothing turns unread on deploy (the old localStorage state is simply
dropped). A new agent starts with `seen_at` null and no messages; a null
`seen_at` with an assistant message counts as unread.

### Backend

In `backend/src/server.ts`, next to `lastMessageAt`:

```ts
const unreadSql = sql<boolean>`exists (select 1 from messages m where m.agent_id = agents.id
  and m.role = 'assistant' and (agents.seen_at is null or m.created_at > agents.seen_at))`;
```

- `GET /api/agents` adds `unread: boolean` and `takeoverRequested: boolean`
  (from `leases.current.takeoverRequested`) per agent (`seenAt` comes along
  with the table columns). `lastMessageAt` stays; nothing else depends on its
  meaning changing.
- `POST /api/agents/:id/seen` sets `seen_at = now()`, 204; 404 for an unknown
  agent.
- `badgeCount()` in `notify.ts`: one query, the number of agents where the
  `unreadSql` condition holds plus `count(*)` of approvals with
  `status = 'pending'`, plus the agents with an open takeover request in the
  lease. `sendPush` calls it once per send and serializes
  `{ ...payload, badgeCount }`. If the count query fails, the push still goes
  out without `badgeCount` (the service worker then leaves the badge alone): a
  missing number is better than a missing approval push.

### Service worker

In the `push` handler, when `typeof data.badgeCount === 'number'` and
`self.navigator.setAppBadge` exists, set it (`clearAppBadge()` at 0) inside the
same `waitUntil`, with errors swallowed. The existing `badge: '/badge.png'`
notification option (the Android status-bar icon) is unrelated and stays.

### Frontend

- `frontend/src/unread.ts` becomes a thin module: `markSeen(agentId)` posts to
  the new endpoint, and `setBadge(count)` feature-detects
  `navigator.setAppBadge` and swallows errors (iOS rejects without notification
  permission).
- `openChat` in `App.tsx` is the chat on screen *and* the page visible: a small
  `useVisible()` hook tracks `visibilitychange`, so coming back to a hidden tab
  or a backgrounded app re-runs the effect and marks the chat seen then.
- `App.tsx` keeps its open-chat effect (mark on open and on leaving, and again
  when the open chat's `lastMessageAt` changes), calling `markSeen` and then
  `reloadAgents`, so the dot and badge clear right away.
- After every agent-list load, `App` sets the badge to
  `agents.filter(a => a.unread && a.id !== openChat).length + pendingApprovals
  + agents.filter(a => a.takeoverRequested).length`.
  Excluding the open chat mirrors the dot, and covers the moment between a
  message arriving and `markSeen` landing.
- The sidebar dot shows `a.unread && a.id !== openChat`.
- Approval decisions: the inbox already reloads agents via `onRefresh`. In chat,
  `ApprovalCard`'s `onDecided` in `Chat.tsx` also calls `onAnswered`, so a
  decision made in the chat updates the badge at once rather than when the
  continued answer ends.
- Return Control in the Browser view reloads the agent list, so the takeover
  item leaves the badge at once.

### Docs

ARCHITECTURE.md §7 gains an as-built note: each push carries the badge count
(agents with unread messages, pending approvals and open takeover requests), the service worker sets
the icon badge, the app sets it on every agent-list load, and seen state is
`agents.seen_at`. A changelog entry `app-icon-badge` records the move from
localStorage, the assistant-only unread rule, the visible-only open chat, and
the stale-until-next-push gap.

## Open questions

- **Q:** Should the badge count only agents with unread messages, or also count
  an agent once more if it has both unread messages and a pending approval?
  **Default:** count both, as the brief says (unread agents + pending
  approvals); an agent with both adds 2.
- **Q:** Should opening the Approvals screen count as seeing anything?
  **Default:** no; only answering an approval lowers its part of the count.

## Alternatives considered

- **Keep seen state per browser and post it to the server for the badge.**
  Each device would keep its own number and the laptop couldn't clear the
  phone; rejected in Refine in favour of one shared state.
- **Silent pushes on every read or answer.** Exact badge everywhere, but iOS
  shows a notification for every push and the brief rules them out.
- **Count unread messages instead of agents.** Ruled out in the brief.
- **A chat open on any device counts as read, visible or not.** Simpler, but a
  hidden tab would silently mark messages read everywhere; rejected.
- **Takeover: post a notice message before the push** so the existing unread
  rule counts it. Rejected for counting the open request itself.
- **Takeover: only correct the text** (takeover pushes carry the count but
  don't raise it). Rejected: the push that most needs the user would show no
  number.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Single agent, Sonnet 5.5.** About nine files on one thread (migration,
  `server.ts`, `notify.ts`, `sw.js`, `unread.ts`, `App.tsx`, `Chat.tsx`, the
  Browser view, plus docs), each edit built on the `unread` field and count the previous one
  defines; nothing to hand off, and no design call harder than transcription.
- Build the migration in this worktree's own backend, not against the user's
  running dev backend, which applies migrations it sees.
