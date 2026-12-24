# Alfred's own notes in tool results aren't screened

Tools mark the fields of a result that Alfred wrote itself (`withNotes`/`alfredOnly` in
`backend/src/notes.ts`), and `screenTools()` screens only the rest. A result made only of Alfred's
text (browser off, a stale ref, the user has control) costs no screener call and writes no
`screenings` row. The takeover note no longer reads like an order ("This is the page as it is now;
continue from it."), after it was flagged as page text aimed at the assistant. Notes are kept in
the new `screenings.notes` column and put back when a flag is approved. Builds on
`screening-experiment`, `screener-second-opinion` and `safe-zone-for-screened-agents`.

## Detail
- The mark is a non-enumerable symbol property: `JSON.stringify` skips it, so the model and
  agents with screening off get the same object as before. A spread copy loses the mark on
  purpose and is screened whole (a spread mark could cover outside text written into a note key).
  `pageResult` takes extra outside fields (`element`) and a note override (the takeover note) so no
  call site spreads a marked result.
- Rejected: stripping known note strings with a regex (brittle, screens less silently when wording
  drifts); tools returning `{ outside, notes }` (changes every result shape and needs a merge on
  every tool set); storing the merged output (breaks `quoteAt` offsets, which index into
  `screenedText(output)`).
- `browser_navigate`'s load failure changed shape: `loadError: <error>` (outside, screened) plus
  the fixed note "Loading didn't finish; this is the page as far as it loaded.", instead of one
  `note` holding the error.
- Errors that embed outside text stay unmarked and screened whole: `errorText(err)`, thrown errors
  caught in `screenTools()`, `changedSinceApproval`, "The browser has a problem: …", "can't be
  reached: …", `MailError` and caught connector errors. Only fixed text, or text echoing only the
  model's own input (a ref, a path, a folder), is marked.
- The Screening view and `screeningJson()` still show `output` only, what the screener read; the
  notes aren't shown there. `clearOldPasses()` clears `notes` with `output`.
- A tool that forgets to mark a note costs a screener call, never an unscreened way in.
