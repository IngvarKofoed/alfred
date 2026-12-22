# Alfred makes its own Web Push keys

Push notifications now work without setup: on first use the backend makes a VAPID key pair and stores it in the new `settings` table, so it stays the same across restarts. `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY` in `.env` are optional and win when set. This revisits `scheduled-tasks`, where push was off without keys in `.env`.

## Detail
- The key must never change on its own: every device subscribes with it, and a new key silently cuts them all off. That's why it lives in Postgres, not in memory or a file in `data/`. If two backends start on an empty table at once, both use whichever pair was inserted first.
- The VAPID subject is `VAPID_SUBJECT` if set, else the https origin of the last page that subscribed (stored as `vapidSubject`), else `mailto:alfred@example.com`. Apple's push service is said to reject placeholder subjects, hence the origin. Not verified against Apple.
- `GET /api/push/key` no longer returns 404; push is always on.
- Same approach as claude-hive (`makeVapidKeys()` in its `packages/backend/src/notifications/push.ts`).
