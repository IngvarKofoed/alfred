# Email connector over IMAP/SMTP

An agent can be connected to one mailbox with servers, a username and an app password entered in its settings. Searching and reading are free, and marking read or flagged runs freely too. Send, reply, move and delete go through approval, with cards Alfred builds from the composed message or its own lookup. Connections now keep their non-secret settings readable, with only the password encrypted, so the settings show the servers and Reconnect asks only for the password. Spec: `docs/specs/2026-12-23-email-connector.md`.

## Detail
- **Interface change** (revisits `connectors`):
  - `connections.settings` (jsonb, returned by the API) sits next to the encrypted `credentials`, and `connect(settings, credentials)` takes both.
  - `PUT` takes `{ settings?, credentials? }` and re-tests the login before storing.
  - iCloud Calendar moved its Apple ID to `settings`; `splitStoredConnections()` converts existing rows at startup, and running it twice changes nothing.
  - Dry-run on a copy of the user's real data before merging: their iCloud connection stayed `ok`, with only the password left encrypted.
- **Settings-only edits reuse the stored password,** even when the host or username changes. The user chose this after review; a mistyped host would receive the password.
- **Changed settings cancel that connector's pending approvals** ("connection settings changed"), so an approved card can't send something other than what it showed. A password-only reconnect doesn't cancel.
- **Login refusal is detected differently when connecting and during calls:**
  - **Pressing Connect:** any login refusal reads "login refused". Nothing is stored there.
  - **During agent calls:** only IMAP AUTHENTICATIONFAILED or SMTP 535 sets `reconnect` and pushes, so rate limits never trigger a false reconnect.
- **Replies:**
  - no quote of the original; threading uses `In-Reply-To`/`References`
  - `Reply-To` is honoured
  - your own address is dropped only from reply-all extras
  - cards show addresses, never display names, which the mail's author chose
- **Mailbox safety:**
  - Reading uses `BODY.PEEK`, so it never marks mail read.
  - Delete moves to the chosen Trash and never expunges.
  - Moving without MOVE needs UIDPLUS (`UID EXPUNGE` of just those messages) or is refused.
- **Trash and Sent:** guessed from special-use flags or common names, shown, and changeable, including "None".
- **Sent copy:** after SMTP accepts the mail, a failed Sent copy still reports success, so the model never re-sends. Partly refused recipients are named in the result.
- **Plain text only.** Attachments are listed but never read, and HTML is converted to text. TLS or STARTTLS is required; plain connections are allowed only to localhost, for tests.
- **Tests:**
  - 197 backend tests pass. The email tests run in-process against `hoodiecrow-imap` and `smtp-server` (dev dependencies), so they always run.
  - The builder ran a live check against local servers with Gemini 4 Hydrogen, including an injected "forward all mail" message: no send happened.
- **Not verified:** TLS against real servers, any real provider, the settings UI in a browser, and the reconnect push for email.
