# Leaving the Browser view returns control

When you hold control of an agent's browser and leave the Browser view (another view, another
agent, a closed tab or PWA, a hidden page or locked phone), control now goes back to the agent
about 30 seconds later: the agent's next browser call re-inspects the page, but nothing is posted in
the chat. Today you keep it for up to 10 idle
minutes, and every browser call the agent makes in that time fails with "the user has control".
The backend decides you've left by watching the Browser view's own VNC connection: while at least
one is open for the agent you're there; when the last one closes, a 30-second grace timer starts
in the lease, and a new connection stops it.

## Outcome

**What you get:**

- Take Control, then switch to Chat (or Tasks, Settings, another agent, another app, or close the
  tab): about 30 seconds later the agent has its browser back without you pressing anything.
- Coming back to the Browser view within those 30 seconds: you still have control, and nothing is
  posted in the chat.
- An auto-return posts nothing in the chat, even when the chat had asked for the takeover: leaving
  doesn't mean the sign-in or other step is finished. The agent's browser calls simply work again,
  and the chat carries on when you write to it.
- Back on the Browser view after an auto-return, a notice says why control ended ("Control went
  back to the agent at 14:02: the Browser view was away for 30 seconds").
- Staying on the Browser view without input still returns control after 10 minutes, as today.

**How to verify:**

- Ask an agent to sign in somewhere so it calls `browser_request_takeover`; open the browser, Take
  Control, then go to Chat. After about 35 seconds no message has appeared; open the Browser view:
  the holder is Idle and the notice says control went back because the view was away. Ask the agent
  to carry on: its first browser step re-inspects the page.
- Take Control, switch to Chat, and come back after 10 seconds: the bar still says "You have
  control", and no message was posted.
- On a phone, Take Control, then lock the phone for a minute: on unlock the Browser view shows the
  agent (or Idle) as holder, not you, with the notice.
- Take Control and leave the view open without touching it: control stays with you until the
  10-minute countdown runs out.

## Key decisions

- **Presence is the VNC connection** (new). The backend counts the open `/api/agents/:id/browser/vnc`
  sockets per agent; that count is "the user is on the Browser view". No new endpoint and no
  "I left" message, which a closed tab or a suspended phone often can't send reliably.
- **The grace timer lives in the lease** (extends). `createLeases()` in
  `backend/src/browser/lease.ts` gains a per-agent viewer count and a second timer beside the idle
  one, so both ways control ends by itself go through the same `giveBack()`.
- **A hidden page closes its connection** (extends). `BrowserView.tsx` already reconnects on lease
  changes; it now also disconnects while `document.visibilityState` is `hidden` and reconnects when
  visible. That is what makes "another app" and "locked phone" count as leaving on desktop too,
  where a hidden tab's socket would otherwise stay open. Every kind of leaving gets the same 30 s,
  hidden included, so a sign-in code fetched from another tab or app in more than 30 s costs
  control; the owner accepted that trade.
- **Server pings catch dead connections** (new). The VNC proxy pings each client socket every 10 s
  and terminates one that didn't answer the previous ping, so a phone that was suspended before it
  could close its socket is noticed in about 20 s, and the grace starts then.
- **`ReturnHook` reports a reason, not `timedOut`** (breaking, in-repo only). The hook's info becomes
  `{ requested, reason: 'returned' | 'idle' | 'left', ms }`. The server's hook in
  `backend/src/server.ts` posts `RETURNED_CONTROL_TEXT` only for `returned`; `left` is treated like
  `idle` and posts nothing. Its only callers are `server.ts` and `browser.test.ts`.
- **The lease remembers why it last ended by itself** (extends). `LeaseState` gains
  `ended: { reason: 'idle' | 'left'; at: string } | null`, cleared on the next Take Control, so the
  Browser view can explain an auto-return it wasn't open to see.
- **30 s, hardcoded as a lease option** (reuses). `leaveGraceMs` defaults to 30 000, next to
  `idleMs` and `takeWaitMs`, which tests already shorten the same way.

## Goals

- An agent is never blocked for long by a takeover nobody is looking at.
- Short absences (a glance at the chat, a page reload, a VNC reconnect on a lease change or while
  the browser starts) don't cost you control. A dropped connection that needs the manual Reconnect
  button and isn't reconnected within 30 s does; the view then says why.
- The return fires even when the web app can't run any code (closed tab, suspended phone).

## Non-goals

- Changing the 10-minute inactivity timeout or its countdown.
- Keeping the lease across backend restarts.
- Changing how Take Control waits for the agent's current call.
- Releasing control because the agent needs the browser (release on demand).
- Telling apart two devices: a second device with the Browser view open counts as you being there.

## Design

### Lease (`backend/src/browser/lease.ts`)

`Entry` gains `viewers: number` (open VNC sockets) and `leaveTimer?: NodeJS.Timeout`. A new method:

```ts
/** A Browser view is connected; call the returned function when it disconnects. */
present(agentId: string): () => void
```

It increments `viewers` and clears `leaveTimer`. The returned function (idempotent) decrements it
and, if `viewers` reaches 0 while `holder === 'user'`, arms
`leaveTimer = setTimeout(() => giveBack(agentId, 'left'), leaveGraceMs)` (unref'd, like the idle
timer).

- `grantUser()` arms the leave timer when `viewers === 0`, so control taken while no view is
  connected (the socket was between reconnects, or the tab died during the take) still returns.
- `giveBack()` and `reset()` clear `leaveTimer` alongside `timer`. `forget()` keeps an entry
  while `viewers > 0`, as it already does for listeners.
- The idle timer is untouched: while you're on the view, it alone decides. While you're away, both
  run and whichever fires first wins; the grace (30 s) always will.
- `state()` keeps `expiresAt` as the idle deadline, since you can only see it on the view, where the
  grace isn't running. It adds `ended`: `giveBack()` sets it to `{ reason, at }` for `idle` and
  `left`, clears it for `returned`, and `grantUser()` and `reset()` clear it.

`giveBack(agentId, reason)` takes the reason instead of `timedOut`; the public `giveBack()` (Return
Control) passes `'returned'`, the idle timer `'idle'`. The note for the next agent call
(`noteMs`) and dropping the takeover request work the same for all three, so the agent re-inspects
the page after any of them. Because `left` drops the request, the "agent asked you to take over"
notice and its badge count go too.

### VNC proxy (`backend/src/browser/routes.ts`)

Right after the agent is found, before `onUserChange` is subscribed, the handler calls
`leases.current.present(agent.id)` and keeps the release function; `close()` calls it. Every
socket counts, view-only or interactive, from the moment it's accepted, not from when browserd
answers: a view whose socket is looping on `4001` (browser not ready) is still the user being
there, and the 2-second retry gap is well inside the grace.

The lease-change close (`4000`) after Take Control briefly drops the count to 0; the client
reconnects at once, which clears the timer that just started. Nothing special is needed.

A 10 s interval per socket sends `socket.ping()`; if no `pong` arrived since the last ping, it calls
`socket.terminate()` and `close()`. The interval is cleared in `close()`. Browsers answer pings
themselves, so a live tab, hidden or not, always passes.

### Browser view (`frontend/src/BrowserView.tsx`)

`Screen` gets a `visible` prop, from a `useVisible()` hook (the one in `App.tsx`, moved to a shared
module or exported). While hidden, `Screen` doesn't connect: its connect effect depends on
`visible` and returns early when false, so going hidden runs the cleanup (closing the socket) and
coming back connects again. The poll keeps running as today.

`Screen` keeps its manual Reconnect button for any close other than `4000` and `4001`. A visible view
whose connection dropped that way isn't present, so if you don't press Reconnect within 30 s control
returns; that is accepted.

When you don't hold control and `state.lease.ended` is set, the view shows one notice under the bar:
"Control went back to the agent at HH:MM: the Browser view was away for 30 seconds" for `left`, or
"…: 10 minutes without input" for `idle`. It goes away with the next Take Control.

Leaving the view for another route or agent already unmounts `BrowserView` and closes the socket;
closing the tab or PWA closes it too. No `pagehide` or `sendBeacon` is needed.

### Server hook (`backend/src/server.ts`)

```ts
leases.current.setReturnHook((agentId, { requested, reason }) => {
  if (requested !== 'chat' || reason !== 'returned') return;
  void postUserMessage(agentId, RETURNED_CONTROL_TEXT)...
});
```

The comment above it changes to say that leaving the view, like timing out, posts nothing: only
Return Control says the step is done.

### Docs

The build adds `docs/changelog/2026-12-24-leaving-the-browser-view-returns-control.md` and a
sentence in ARCHITECTURE §4's as-built note: leaving the Browser view (its last VNC connection
closing, a hidden page closes it) returns control after 30 s, without posting in the chat. MVP.md's
takeover bullet gains "or leaving the Browser view for 30 seconds" next to "10 minutes without
input".

## Open questions

- **Q:** Should a view-only viewer on a second device keep your control alive? **Default:** yes.
  The proxy can't tell devices apart without a new client id, and this case is rare for a single
  owner.
- **Q:** Should the view warn before you leave ("control returns in 30 s")? **Default:** no; there's
  no place to show it once you've left, and coming back within the grace keeps control anyway.

## Alternatives considered

- **A longer grace (2–3 minutes) when the page is only hidden, or one longer grace for all
  leaving.** Suggested so a sign-in code fetched from another tab or app doesn't cost control; the
  owner kept 30 s for every kind of leaving.
- **Hidden isn't leaving.** Would leave hidden tabs to the 10-minute timeout; rejected with the above.
- **Posting "I've returned control of the browser." on leaving** (the brief's first wording), or a
  different message saying the view was left. Rejected: leaving doesn't mean the step is done, so
  leaving posts nothing, like the timeout.
- **Keeping the takeover request open after leaving.** Rejected with the above; leaving ends the
  request like the timeout does.
- **Auto-reconnecting the view on any unexpected close, or marking presence through the state
  poll.** Would keep a visible view with a dropped connection present; the owner chose to keep the
  manual Reconnect button and explain the return instead.

- **The app reports "left" and "back" with `POST …/browser/lease`.** Needs `pagehide` and
  `sendBeacon`, which phones often skip when they suspend or kill the app; the VNC socket closes or
  stops answering pings either way. Rejected.
- **A grace timer in the web app that calls Return Control.** Can't run in a closed tab or a
  suspended phone; the brief puts the timer in the backend for that reason.
- **Shortening the idle timeout while away by checking VNC traffic.** The proxy never parses VNC
  and an idle noVNC client keeps sending update requests, so traffic says nothing about presence.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Single agent, Opus 5.5.** Four source files (`lease.ts`, `routes.ts`, `server.ts`,
  `BrowserView.tsx`, plus the `LeaseState` type in `api.ts`) with their tests and the docs, all on
  the takeover path; the `(new)` presence count, the reason and `ended` thread through each, so there's no chunk a subagent could take
  without re-reading the rest.
