# Open the agent's browser from the chat

The agent can now hand you its browser from the chat. A takeover request (`browser_request_takeover`) puts an **Open browser** button under its row. A new chat-only tool, `browser_show_user {note?}`, puts the same button in an answer with no push and no takeover, for "look at what I found". The button links to the Browser view, where you can still Take Control.

## Detail
- **The button rides on the activity row** (`openBrowser: true`, like `fileId` for shown images), so it survives a reload. It's drawn only once the call is done.
- **`browser_show_user` is `read`-level, and isn't an untrusted-content tool**, since it returns no page content. It's left out of task runs because they have nothing in the chat to put a button on.
- **Verified:**
  - 272 backend tests pass.
  - Live with Gemini 4 Hydrogen: asked to "let me look at it myself", the agent opened the page and called `browser_show_user`, and the row came back with `openBrowser`.
- **Not verified:** the button in a real browser. This was asked for before keyboard support for phones (typing during takeover), which is still missing.
- **The preamble names `browser_show_user` for chat answers only.** Task runs share the preamble but don't have the tool, so an unqualified hint would have them call a tool that isn't there.
