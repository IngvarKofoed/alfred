# Connectors, with iCloud Calendar first

Agents can now reach outside services through **connectors**: a backend `Connector` interface (`backend/src/connectors/`) that links one agent to one account and gives it tools. Credentials are stored encrypted, with the key outside the database. iCloud Calendar is the first connector: reading is free, and creating, changing and deleting events go through approval. The card shows the event as Alfred looked it up, never the agent's description. Calendar data can't leave through the web tools, a task or a rendered image without your say. Spec: `docs/specs/2026-12-23-connectors.md`; CONCEPT.md, ARCHITECTURE.md and MVP.md were updated.

## Detail
- **Interface members:** `connect`, `resources`, `parseConfig`, `initialConfig`, `usable`, `risk`, `tools`, `describeCall`, `activity`, `untrusted`, `private`.
- **One connection per agent and connector.** Tool names are prefixed with the kind (`icloud_calendar_*`), and the registry throws on duplicate names, because renaming a tool later would orphan its `toolRisk` overrides and stored approvals.
- **A settings component per connector** (`frontend/src/connectors/index.ts`), chosen over a generic form built from field descriptions: later connectors (OAuth, pickers) will need different UI. The backend API is generic.
- **Secrets:**
  - AES-256-GCM. The key comes from `ALFRED_SECRET_KEY`, or from `data/secret.key`, auto-created with mode 0600. A set but invalid env key stops startup, and a lost key makes connections "reconnect".
  - The key is kept out of Postgres on purpose; this differs from the push keys (changelog `self-made-vapid-keys`).
  - In dev, the key and PGlite share `data/`, so a copy of that folder holds both. Docker bind-mounts `./data:/app/data`.
- **`describeCall` runs in the AI SDK's async `toolApproval` callback.** A refusal is answered `denied` within the same step: no pause, no push, and a `refused` approval row for the history. Calls already decided aren't looked up again on resume.
- **Exfiltration, as decided with the user:**
  - After **private** connector data, `web_search` and `url_context` are dropped, and `fetch_page` becomes consequential for the rest of that answer or run.
  - After **connector** content (`connectorSeen`), `create_task` and `update_task` become consequential in chat. Web content alone doesn't do this; it still only drives the memory guard.
  - A task gets `privateNotes` when its instructions or notes are written after a private read, and also when one of its runs read private data, because later runs see earlier runs' summaries. A flagged task's runs start locked down until the user unlocks it.
  - In chat, `list_tasks` returning a task flagged `privateNotes` locks the answer down like a private read (found in review: a flagged task's notes otherwise reached an unlocked answer).
  - Markdown images render as links and are never loaded.
  - The lockdown is per answer; the next chat answer starts fresh.
- **Broken connections keep their tools,** which return a clear error. A 401 sets `reconnect` with one push (url `/#/a/<id>/settings`). A network error or 5xx sets `unreachable`, which clears on the next success.
- **iCloud specifics:**
  - The CalDAV URL can be overridden with `ICLOUD_CALDAV_URL`.
  - No attendees, since iCloud would email invitations. Repeating events get text changes only, never a new time.
  - Update patches the fetched `VEVENT` in place and bumps `SEQUENCE`. Writes are UTC.
  - Etags are sent with `If-Match`.
- **Task lock, as decided with the user:** the Tasks panel shows a flagged task as "Locked down — read private data" with an **Unlock** button (`POST /api/tasks/:id/unlock`). Unlock clears `privateNotes` and sets `tasks.historyFrom`, so later runs see only runs and notifications after it. Rejected: clearing the flag when the user edits instructions or notes, because earlier runs' summaries would still reach the next, unlocked run. `PATCH /api/tasks/:id` also takes `instructions` and `notes`, and doesn't unlock.
- **Renaming a repeating event changes every `VEVENT` of it,** including occurrences moved on a device (`RECURRENCE-ID`), so the card's "all occurrences" is true.
- **Verified:**
  - 171 backend tests pass, and the 9 Radicale tests. The Radicale CalDAV tests run only with `RADICALE_URL` set; how to run them is in the header of `backend/src/icloudCalendar.test.ts`.
  - The builder ran a live check against Radicale with Gemini 4 Hydrogen.
- **Not verified:** real iCloud (needs the user's app-specific password), the settings UI in a browser, push delivery, and the 502 path against Apple.
