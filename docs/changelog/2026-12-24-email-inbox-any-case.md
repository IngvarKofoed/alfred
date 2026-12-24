# Email search accepts "Inbox" for INBOX

`email_search` with `folder: "Inbox"` (or any other spelling of INBOX) now searches the ticked INBOX, rather than refusing it as a folder the agent may not read. IMAP treats INBOX as case-insensitive (RFC 3501 §5.1), and models tend to write "Inbox", so every such search used to cost a failed call, a `email_folders` call and a retry.

## Detail
- Only the search's `folder` argument is matched loosely, since it's the only one the model types. Message ids come from the server and stay exact, and every other folder name still has to match exactly.
