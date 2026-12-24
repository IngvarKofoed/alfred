# Don't screen Alfred's own notes

`screenTools()` (`backend/src/screener.ts`) screens a tool's whole result object, so text Alfred
wrote itself reaches the screener mixed in with the outside content. The takeover note ("…Here is
the page now; act on this…", `takeoverNote` in `backend/src/browser/tools.ts`) was flagged as page
text aimed at the assistant, the second opinion agreed, and a breaking-news task run stopped for an
approval that meant nothing. With this change each screened tool marks which fields of its result
are Alfred's own notes. `screenTools()` screens only the rest, then puts the notes back after the
verdict. A result made only of Alfred's text isn't screened at all. Agents with screening off see
no change, and the agent still gets the same combined result.

## Outcome

**What you get:**

- After you return control of the browser, the agent's next browser call is no longer flagged
  because of Alfred's own takeover note. The note now says "This is the page as it is now;
  continue from it." instead of "act on this".
- Results made only of Alfred's text, such as "The browser is turned off." or a stale element ref,
  cost no screener call and add no row to the Screening view.
- A flagged result you approve still reaches the agent with its notes. The Screening view shows
  exactly the text the screener read, with the quote highlighted in the right place.

**How to verify:**

- On a screened agent, start a browser task, take control, return it, and let the agent carry on.
  The Screening view's row for that call has the page (URL, title, snapshot) but no "The user had
  control…" text, and the answer doesn't stop for approval unless the page itself is flagged.
- Take control of a screened agent's browser and, while you hold it, ask the agent in chat to
  look at the page. It answers that you have control. No new row appears in the Screening view
  for that call, and Usage shows no new screening cost.
- Approve a flagged browser result that carried a note (for example a cut snapshot). The agent's
  next step sees the page and the note "The snapshot was cut at…". This needs a page over 40,000
  characters that the screener also flags, so it's rarely set up by hand; the merge is checked
  automatically instead.

## Key decisions

- **Notes ride on the result as a hidden marker** (new). A helper `withNotes(outside, notes)` in a
  new `backend/src/notes.ts` returns `{ ...outside, ...notes }` and records the note keys under a
  `Symbol` property, set with `Object.defineProperty` as non-enumerable, so a spread copy of the
  result carries no mark and is screened whole. `JSON.stringify` skips symbol keys, so the model and agents with screening
  off get exactly the object they get today. Only `screenTools()` reads the marker. That's why
  the wrapper doesn't have to be in the path for an unscreened agent.
- **Unmarked means outside** (extends). A result or field without the marker is screened whole, as
  today. A tool that forgets to mark a note costs a screener call, never an unscreened way in.
  Thrown errors caught in `screenTools()` and every `errorText(err)` stay unmarked.
- **Outside text inside a note moves to its own field** (diverges). Where a note embeds outside
  text, the tool splits it: `browser_navigate`'s "Loading didn't finish: <error>" becomes the note
  "Loading didn't finish; this is the page as far as it loaded." plus an outside field
  `loadError: <error>`. That one result changes shape slightly for the model, which breaks the
  brief's "same combined result" for that case only. A single string can't be part-screened, and
  the split keeps the screened payload and the merge simple.
- **Error messages with anything embedded stay screened whole** (reuses). Errors that embed a
  page URL, a Docker or network error, or a mail server's message (`changedSinceApproval`,
  "The browser can't be reached: …", `MailError`) aren't split. They're rare and worded as plain
  statements, so screening their fixed text does no harm. Only fixed-text errors, or errors that
  embed nothing but the model's own input (a ref, a path, a folder name), are marked as notes.
- **No outside part, no screening** (new). When the outside part is empty after the notes are
  removed, `screenTools()` returns the result as is: no `screenText()` call, no `screenings` row,
  and no entry in `ctx.verdicts`, so the activity row shows no "screened" label.
- **`screenings.output` holds only what was screened; a new `screenings.notes` holds the rest**
  (extends). Quote offsets (`quoteAt`) are computed against `screenedText(output)` in the Screening
  view, so `output` must stay exactly what the screener read. A nullable `notes jsonb` column keeps
  the notes, and `applyScreeningDecisions()` (`backend/src/approvals.ts`) merges them back into an
  approved result. Needs a Drizzle migration. `clearOldPasses()` clears `notes` along with `output`.
- **The takeover note is reworded** (reuses). "This is the page as it is now; continue from it."
  replaces "Here is the page now; act on this." It still tells the agent the returned snapshot is
  current, so the agent doesn't take another one, but it no longer reads like an order, even to a
  human reviewer.

## Goals

- No screener flag caused by text Alfred wrote.
- No screener cost for results that carry no outside text.
- The agent's view of every result stays what it is today, except `browser_navigate`'s load error.

## Non-goals

- Changing the screener's rules or the second opinion.
- Remembering approved items so the same flag doesn't come back.
- Screening per item (single emails or events).
- Any change for agents with screening off.
- The `held` and `withheld` placeholders: they're added after screening and stay that way.

## Design

### `backend/src/notes.ts`

```ts
const NOTE_KEYS = Symbol('alfred.notes');
export function withNotes<T extends object>(outside: T, notes: Record<string, unknown>): T & typeof notes;
export const alfredOnly = (notes: Record<string, unknown>) => withNotes({}, notes);
export function splitNotes(output: unknown): { outside: unknown; notes: Record<string, unknown> | null };
```

`splitNotes` returns `{ outside: output, notes: null }` for anything unmarked. For a marked object
it returns the object without the note keys as `outside`, and the note fields as `notes`. On a key
collision the note wins, as the spread order does today (the takeover note replaces the "snapshot
was cut" note on the same `note` key). `withNotes` sets the marker with `Object.defineProperty`
(non-enumerable), so marks don't survive a spread: `{ ...withNotes(a, b) }` is unmarked and is
screened whole. That's the safe direction. A spread mark could otherwise keep a key such as `note`
marked after outside text was written into it. A test pins this. No call site spreads a marked
result. `pageResult` takes the extra outside fields as a parameter
(`pageResult(session, page, flags, { element })` for `browser_click` and `browser_type`) and marks
the merged object itself. `withPage` passes the takeover note through `withNotes` over the page
result, without spreading it.

### `screenTools()`

After the tool runs (or its error is caught as an unmarked `{ error }`):

1. `const { outside, notes } = splitNotes(output)`.
2. If `outside` is an empty object, return `output`. There's no call, no row and no verdict.
3. Otherwise `screenText({ output: outside })` and
   `recordScreening(..., { output: outside, notes })`.
4. A pass returns `output` (the original, merged object). A flag returns `held` or `withheld` as
   today.

`isScreenedTool()` is unchanged. Marking decides what is screened inside a result, not which tools
are screened.

### Audit of screened tools

Outside text is anything a page, a file, a command, a mail or calendar server, or a fetched site
produced. The model's own input (a ref, a path, a URL it chose) counts as Alfred's when it's
echoed inside a fixed message.

| Tool | Outside (screened) | Alfred's notes (not screened) |
|---|---|---|
| Browser page results (`pageResult`) | `url`, `title`, `tabs`, `snapshot`; `element` on click and type (the element's name comes from the page) | `note` "The snapshot was cut at…"; the takeover `note` |
| `browser_navigate` load failure | `loadError` (new field) | `note` "Loading didn't finish; this is the page as far as it loaded." |
| Browser errors | `changedSinceApproval` messages (they carry the page URL); "has a problem: …" and "can't be reached: …" from `browsers.current.session`; `errorText(err)` | Alfred-only: "The browser is turned off…", "The browser is starting…", `UserHasControl`, `resolveRef` errors, "Give the index…", "Only http and https pages can be opened." |
| `browser_tabs` list | `tabs` | none |
| `workspace_exec` | `stdout`, `stderr`, `exitCode`; `errorText(err)` | `note` (timed out, output cut); Alfred-only "The command was cancelled." |
| `workspace_read` | `content`, `path`, `totalChars`, `binary`; `errorText(err)` | `note` (binary file, showing characters…); Alfred-only `OUTSIDE` path error |
| `workspace_list` | entries; `errorText(err)` | Alfred-only `OUTSIDE` path error |
| `fetch_page` | everything, errors included: they embed hosts and redirect targets | none |
| Connector read tools (`connections.ts` wrapper, email, iCloud Calendar) | connector data; thrown error text (`MailError`, the wrapper's `err.message`) | Alfred-only: `removedText`, `reconnectText`, "Unknown tool…", input checks ("since must be a date…", folder or calendar not readable), `GONE`, "The message is too large to read here." |

Connector write tools aren't screened (`isScreenedTool`), so their refusals need no marking.
`browser_request_takeover` and `browser_show_user` aren't screened either.

### Storage and approval

Migration: `ALTER TABLE screenings ADD COLUMN notes jsonb`. `recordScreening()` stores
`storable(notes)` there. `applyScreeningDecisions()` uses `{ ...s.output, ...s.notes }` for an
approved row whose `notes` is set and whose `output` is an object, and `s.output` otherwise.
`screeningJson()` and the Screening view show `output` only, which is what the screener read.

## Open questions

- **Q:** Should the Screening view show the unscreened notes, for example as a muted "Alfred's note
  (not screened)" line under the text? **Default:** no. The view shows what the screener read.
  The notes are Alfred's fixed strings and add nothing to judging a verdict.
- **Q:** Should errors that embed outside text (browser "can't be reached: …", `MailError`) also be
  split into a note and an outside field, like `loadError`? **Default:** no. They're rare and
  declarative, and splitting them changes more result shapes for little gain.

## Alternatives considered

- **Tools return `{ outside, notes }` and every call site merges.** Changes the shape for agents
  with screening off too, or needs a merge wrapper on every tool set. The symbol marker gets the
  same split with no change outside `screenTools()`.
- **Strip known note strings with a regex before screening.** Brittle, and it silently screens less
  when a note's wording drifts. Rejected.
- **Takeover note "…re-inspect it before continuing."** The first draft's wording. Rejected: it
  can read as "take another snapshot", which costs an extra step and screener call per takeover.
- **Store the merged output and screen only part of it.** Breaks the Screening view's quote
  offsets, which index into the stored text.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Multi-agent: the lead plus 1 chunk.** The lead builds `backend/src/notes.ts`, the
  `screenTools()` split, the `screenings.notes` migration with `recordScreening` and
  `applyScreeningDecisions`, and the browser tools (takeover note, `loadError`). Those tests come
  first: the takeover result screens a payload without the note, and an Alfred-only result makes
  no screener call. Then one subagent marks the workspace and connector tools
  (`computer/tools.ts`, `connectors/connections.ts`, `email.ts`, `icloudCalendar.ts`) from the
  audit table.
- **Opus 5.5 lead, Sonnet 5.5 for the marking sweep.** The sweep follows a settled helper and a
  table. The lead's part holds the `(new)` marker and the storage and merge decisions.

## Amendments

- 2026-12-24: The third How to verify bullet now says it's rarely reproducible by hand and is checked automatically. A flagged result with a note needs a flagged page over 40,000 characters, which no setup step produces.
