# Leaving the Browser view returns control

Holding control of an agent's browser now ends 30 s after you leave the Browser view: another
view or agent, a closed tab or PWA, a hidden page or a locked phone. Presence is the view's own VNC
connection: the lease counts open sockets per agent, a hidden page closes its socket, and the proxy
pings every 10 s so a suspended phone's dead socket is dropped. Like the 10-minute timeout, it posts
nothing in the chat; the Browser view later says why control went back.

## Detail
- Builds on `agent-browser` (the lease and VNC proxy) and `open-browser-from-chat` (the "I've
  returned control of the browser." message on Return Control, which leaving doesn't post: leaving
  doesn't mean the sign-in step is done). Leaving drops the takeover request like the timeout.
- `ReturnHook` now gets `reason: 'returned' | 'idle' | 'left'` instead of `timedOut`.
  `LeaseState` gains `ended: { reason, at } | null`, set when control ended by itself and cleared
  by the next Take Control, Return Control or reset.
- Rejected `pagehide` + `sendBeacon` "I left" reports and a grace timer in the web app: phones
  often skip them when they suspend or kill the app, and a closed tab runs no code.
- Rejected a longer grace (2–3 min) for a merely hidden page: fetching a sign-in code from another
  app for more than 30 s costs control; the owner accepted that.
- A second device with the Browser view open counts as you being there; devices aren't told apart.
- A connection that drops with a close other than 4000/4001 shows the manual Reconnect button;
  not pressing it within 30 s costs control (accepted). The 4000 (lease change) and 4001 (browser
  not ready, 2 s retry) reconnects stay well inside the grace.
- Take Control with no view connected arms the grace at once, so a take from a dying tab still
  returns.
- The lease is still in memory only; a backend restart drops presence and `ended` along with it.
