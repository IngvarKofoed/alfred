# Agent browser with takeover

An agent can now have its own persistent browser: headful Chromium in a second container (`alfred-browser-<id>`) on its own network, driven by the backend through Playwright over CDP with Playwright-MCP-style tools. You watch it live through noVNC in the Browser view and can Take Control to log in or solve a CAPTCHA, then Return Control. Spec: `docs/specs/2026-12-23-agent-browser.md`.

## Detail
- **Separate container, deliberately against the earlier ARCHITECTURE §3** (Chromium in the computer's container). The browser holds signed-in sessions, and the computer's shell runs internet code freely; separate networks make "the shell can't reach the browser" a wall, not Unix permissions. Checked live: from the computer, all four of the browser's ports time out.
- **Only `browserd` listens** (port 7001, bearer token). It relays `/cdp` to Chromium's localhost debugging port and `/vnc/view` / `/vnc/control` to two x11vnc servers on **Unix sockets only**.
  - x11vnc can accept WebSocket clients on TCP without an origin check, so a web page could have taken over the browser.
  - Checked live: from a page, 5900 and 5901 fail and 9222 never opens.
- **View-only vs control is two x11vnc servers,** not parsing VNC input. The backend connects you to the one your lease allows and closes your socket with 4000 only when the `user` holder changes. Closing on agent calls made the picture flicker.
  - Other close codes: 4001 (not ready; retry after 2 s), 4403, 4404, 4409.
- **The lease is in memory and runs never wait for it.** While you hold it, browser tools return "the user has control". The first call after a takeover returns a fresh snapshot with a note instead of acting.
  - **Chat:** when the agent asked for takeover in chat, Return Control posts "I've returned control of the browser." and the agent carries on.
  - **Inactivity:** the timeout is 10 minutes, measured from activity the Browser view reports. An idle noVNC client keeps sending update requests, so the bytes on the connection can't tell activity apart.
- **Gating, as decided in review:**
  - Click, type and named-key press are consequential when the agent declares it, with cards from facts: the page URL and the element's role and name, resolved by the backend on the live page. An approved call re-checks the element.
  - After private data, navigate, type and Enter need approval.
  - `browser_press` takes named keys only, never printable characters.
  - `browser_navigate` takes only `http`/`https`.
  - Page content counts as untrusted, not private; the gaps this leaves are listed in the spec's Non-goals.
- **Playwright refs:** `page.ariaSnapshot({ mode: 'ai' })` and `aria-ref=` (playwright-core 1.66.1, public API). A **default-mode** element snapshot makes Playwright forget the page's refs, so every later `aria-ref` lookup hangs; that broke every click and type in the first live run. Element descriptions are read in `ai` mode, and the test fake asserts it.
- **Session survives restarts:**
  - On stop, the entrypoint asks Chromium to quit over CDP (`Browser.close`, `browserd/close.js`) and waits for it to be gone before stopping Xvfb. With SIGTERM alone, the display went first and Chromium crashed without saving.
  - A managed policy `RestoreOnStartup: 1` keeps session cookies, which `--restore-last-session` alone drops.
  - Checked live: tabs and a session cookie survive Restart.
- **JavaScript dialogs:** Playwright auto-dismisses dialogs nobody listens for, which would have answered every `confirm()` or `prompt()` during a takeover. The session listens instead: dialogs opened while you hold the lease stay open for you, and are settled (beforeunload accepted, the rest dismissed) before the agent's next call.
- **An approved click, type or key re-checks the page** (origin and path) as well as the element, since a task run can use the browser while a chat approval waits. Page titles, tab visibility and key presses are time-limited, so a busy page can't hold the lease.
- **Subnets:** one allocator (`backend/src/subnets.ts`) behind a lock reads both tables and Docker's agent networks, and retries on Docker's overlap error; the computer manager uses it too. The step cap is 50 when the browser or the computer is on.
- **Chromium runs with `--no-sandbox`** under gVisor, which is the boundary; its own sandbox can't start without capabilities.
- **The answer started by Return Control isn't streamed.** The chat polls quickly while its last message is from the user and nothing is streaming. If an answer ever fails without storing a reply, that polling continues until the next message.
- **Known gap: the VNC WebSocket's cross-site check relies on `Sec-Fetch-Site`.** A browser that doesn't send it passes. Checking `Origin` too needs the Vite proxy to pass on the original host. This is the same posture as the rest of the API, which has no login and no CSRF check (tailnet-only).
- **Verified:**
  - 271 backend, 39 execd and 13 browserd tests pass.
  - Live with Gemini 4 Hydrogen on a scratch database: browsing, the live picture through the backend (RFB banner), Take Control closing with 4000, the "user has control" error, the post-takeover note, the approval card for a form submit with approve-and-continue, takeover request and chat resume, isolation from the computer and from pages, and session restore.
- **Not verified:**
  - the Browser view and noVNC in a real browser, including the countdown and activity reporting;
  - the Tailscale/Vite WebSocket path;
  - phones: noVNC opens no on-screen keyboard, so typing during takeover on a phone likely doesn't work;
  - the 10-minute timeout (unit-tested only).
