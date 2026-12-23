# App icon badge on iOS

The home-screen icon shows a number: agents with unread messages, plus pending approvals, plus open browser takeover requests. Every push carries the current count and the service worker sets it; the open app sets it on every agent-list load. For the server to count, "seen" moved from each browser's localStorage to `agents.seen_at`, which the sidebar dots now read too.

## Detail
- Spec: `docs/specs/2026-12-23-app-icon-badge-on-ios.md`. As-built note in ARCHITECTURE section 7.
- Moved from localStorage (`alfred.opened.*`, `markOpened`, `isUnread`): the old per-browser state is dropped. Migration 0011 sets `seen_at = now()` for existing agents so nothing turns unread on deploy.
- Unread means a newer *assistant* message than `seen_at`; the user's own messages and "I've returned control of the browser." never count. Seen is set with the database clock (`now()`), not the browser's.
- Open means visible: a chat counts as open only while `document.visibilityState` is `visible`, so a hidden tab or backgrounded app doesn't mark messages read on every device.
- An agent with an unread message and a pending approval counts 2.
- Stale-until-next-push gap: no push is sent for a chat answer, an approval that expires, or a takeover request lost on a backend restart (the request is in memory), so the closed app's number can be off until the next push or app open.
- `sendPush` now awaits the count before delivering, so pushes land a query later; tests in `connectors.test.ts` and `browser.test.ts` that read the push recorder were adjusted (wait until the push arrives; compare title/body/url only).
- Not verified: the `server.ts` routes (`unread`, `takeoverRequested`, `POST /api/agents/:id/seen`) have no automated test (checked by hand with curl: 204, then `seenAt` set; 404 for an unknown or malformed id), and the badge itself was not verified on a device in this build.
