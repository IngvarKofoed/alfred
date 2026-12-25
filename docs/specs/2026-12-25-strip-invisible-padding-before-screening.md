# Strip invisible padding before screening

Mail often pads its preview line with long runs of zero-width and direction-mark characters, called "preheader padding". The screener and its second opinion both read that padding as hidden text aimed at a model, so harmless mail gets held for approval. The 2026-12-25 ElevenLabs login mails were held this way. The padding also fills the 200-character `email_search` snippet, so the agent sees only the first sentence. This spec adds one helper that cleans text in code: it removes runs of invisible characters and turns Unicode tag characters into visible, marked text. Every untrusted tool result goes through the helper before the screener or the agent sees it, whether screening is on or off. The email snippet is also cleaned before it is clipped, so it gets its full length.

## Outcome

**What you get:**

- Padded marketing and transactional mail (like the ElevenLabs login mails) is no longer held by the screener for its padding.
- `email_search` snippets show 200 characters of real text, not one sentence followed by padding.
- Text hidden in Unicode tag characters, in a mail, page, calendar event or command output, reaches the screener and the agent as visible text, marked as hidden.
- Emoji (including ZWJ sequences and flags such as England's), and Persian, Hebrew and Arabic text, look exactly as before.

**How to verify:**

- Send the agent's mailbox a mail whose plain-text body starts with one sentence followed by 100+ zero-width and direction-mark characters with spaces between them, then more text. Ask the screened agent to search the mail. The search isn't held, and the snippet runs past the first sentence into the text after the padding.
- Have the agent open a page or read a workspace file that contains `hello` written in tag characters (U+E0068 U+E0065 …). With screening off, the agent's result shows `[hidden text: hello]`. With screening on, the row in the Screening view shows `[hidden text: hello]`, and so does the approval card if the result is flagged; the agent sees the text once the owner approves it.
- A mail or page containing 👨‍👩‍👧‍👦, 🏴󠁧󠁢󠁥󠁮󠁧󠁿 and a Persian sentence with ZWNJ comes back with those characters byte for byte unchanged.
- With screening off for an agent, the same padded mail still comes back cleaned.

## Key decisions

- **One pure helper module** (new). `backend/src/invisible.ts` exports `cleanText(s)` for one string and `cleanResult(v)` for a whole tool result. It has no dependencies and no I/O, so it can be tested on its own and the email connector can call `cleanText` directly.
- **Cleaning wraps tools, like screening does** (extends). `cleanTools(tools)` wraps `execute` on every tool that `isScreenedTool()` (`screener.ts`) matches, and runs `cleanResult` on what the tool returns. It is placed under `screenTools()`, so the screener reads the cleaned text: `screen ? screenTools(cleanTools(tools), screen) : cleanTools(tools)` in `chat.ts` and `scheduler.ts`. This reuses the screener's definition of "untrusted result" instead of keeping a second list, and applies whether screening is on or off.
- **The email snippet is cleaned before it is clipped** (extends). `searchFolder` in `connectors/email.ts` becomes `clip(oneLine(cleanText(...)), SNIPPET)`. The generic wrapper runs too late for this: by then the padding has already used up the 200 characters. Subjects and the `email_read` body are covered by the wrapper. Running `cleanText` a second time changes nothing, so cleaning twice is harmless.
- **Only runs of 3 or more are removed** (new). A single invisible character, or a pair, stays. ZWJ in emoji, ZWNJ in Persian and direction marks in mixed RTL text appear alone or in pairs, while padding comes in runs of dozens. Any Unicode space other than a newline (category Zs, such as the plain space, NBSP and U+2007 figure space, plus tab) counts as part of the run when it sits between invisible characters. Padding in the wild often puts such spaces between every invisible character.
- **Tag characters are decoded, not dropped** (new). They can spell out real hidden text, and dropping them would hide an injection from the screener. Each run of them becomes `[hidden text: <ASCII>]`, so the screener and the agent read both what it says and that it was hidden. The screener prompt is unchanged: a visible "hidden text" marker is what its existing rule is meant to catch.
- **Only the three real subdivision flags are left alone** (new). U+1F3F4, then the tag spelling of `gbeng`, `gbsct` or `gbwls`, then U+E007F, is the England, Scotland or Wales flag emoji. Without this exception those flags would be marked as hidden text. Any other tag run after U+1F3F4, however short, is decoded and marked like any other, so a fake "flag" can't carry hidden text.
- **Alfred's own notes aren't touched** (reuses). `cleanResult` splits the result with `splitNotes()` (`notes.ts`), cleans only the outside part, and merges the notes back with `withNotes()`, so the result keeps its marks and `screenTools()` still skips the notes.

## Goals

- No approval card caused by invisible padding alone.
- The agent gets the real content of padded text, within the same length limits.
- Tag-character text is never silently removed. It becomes visible and gets screened.

## Non-goals

- Changing the screener prompt or its invisible-text rule (`screener.ts`).
- Cleaning the owner's messages, memory, task instructions or notes, history search results, or Alfred's own notes.
- Outgoing text: drafts the agent writes, the outgoing check, the text of approval cards.
- Provider-run tools (web search, `urlContext`) for agents without screening. Their results never pass through Alfred's code.
- Other ways to hide data, such as variation-selector "emoji smuggling" (U+FE00–FE0F, U+E0100–E01EF) or homoglyphs.
- Deciding the pending ElevenLabs approval.

## Design

### `cleanText(s: string): string`

The helper makes two passes, both regex-based with the `u` flag.

1. **Tag characters.** First it finds the three real subdivision flags: U+1F3F4, then the tag characters for `gbeng`, `gbsct` or `gbwls` (U+E0067 U+E0062 …), then U+E007F. These are kept exactly as they are. Any other tag run after U+1F3F4 is treated as below; a unit test covers a long fake flag. Every other maximal run of `[\u{E0000}-\u{E007F}]` is decoded character by character: code point minus 0xE0000, keeping only printable ASCII (0x20–0x7E). Controls such as U+E0001 (language tag) and U+E007F (cancel tag) decode to nothing. The run is then replaced with `[hidden text: <decoded>]`, or `[hidden text]` when nothing printable is left.
2. **Invisible runs.** The invisible set `I` is these code points: U+200B, U+200C, U+200D, U+200E, U+200F, U+034F, U+00AD, U+2060, U+2061, U+2062, U+2063, U+2064 and U+FEFF. In code it's written with `\u` escapes, never as literal characters. A run is a maximal stretch that starts and ends with a character from `I`, may contain spaces between them, and holds at least 3 characters from `I`. A "space" here is any Unicode space that isn't a newline: category Zs (`\p{Zs}`, which includes U+0020, U+00A0 and U+2007) plus tab. Spaces directly around the run belong to it too. The run is replaced with a single space if it held or touched any space, and with nothing otherwise. Newlines are never part of a run, so the line structure of a body or snapshot stays the same.

The unit tests use the raw body of one of the held ElevenLabs mails as a fixture, so the rule is checked against real padding and not only synthetic padding.

A string with nothing to clean comes back unchanged (the same string), so most results cost one regex test.

### `cleanResult(v: unknown): unknown`

This walks the result. Strings go through `cleanText`. Arrays and plain objects are copied with their values cleaned, and keys are kept as they are. Anything else (numbers, booleans, null, non-plain objects) passes through unchanged. Before walking, `splitNotes()` separates Alfred's notes, and when there were notes, the cleaned outside part is merged back with `withNotes()`. A result with nothing to clean comes back as the same object.

### `cleanTools(tools: ToolSet | undefined): ToolSet | undefined`

This works the same way as `screenTools()`. For each tool that has an `execute` and that `isScreenedTool(name)` matches, it returns a copy whose `execute` awaits the original and returns `cleanResult(output)`. Thrown errors pass through untouched, and `screenTools()` turns them into `{ error }` results as it does now. In chat it is applied in the function that builds the tool set (`chat.ts`, the `mergeTools(...)` before `screenTools`). In tasks it is applied to `allTools` in `scheduler.ts`. Approved calls run through `guardTools()` (`approvals.ts`) on the same tool set, so they are cleaned too.

Because cleaning happens before screening, the Screening view and the screening approval card show the cleaned text, and so does the copy the agent gets when a flag is approved. That copy is what the agent would have read anyway.

### Email

The only change in `connectors/email.ts` is the snippet line in `searchFolder`, which now calls `cleanText` before `oneLine` and `clip`. Everything else in the connector's results is cleaned by the wrapper.

### Changelog

A new entry, `docs/changelog/2026-12-25-invisible-padding-stripped.md`, cites `screener-second-opinion` and `email-connector`. Its Detail section records the rule of 3, the subdivision-flag exception, and the gaps listed under Non-goals.

## Open questions

- **Q:** Should approval cards that quote an original mail's subject (the reply card's "In reply to", the move/delete card's message lines) also use `cleanText`, so a padded subject doesn't take up the card? **Default:** no. Cards are outgoing and owner-facing, which the brief leaves out of scope. Revisit if a card shows padding.
- **Q:** Should a stray single tag character (for example one U+E0041 in a page) be marked too? **Default:** yes. Any tag character outside a flag is marked, since no ordinary text uses them.
- **Q:** `workspace_read` of a file that really contains such runs (for example a test fixture) now shows the agent a cleaned copy. Is that acceptable? **Default:** yes. The agent can still see the raw bytes with `workspace_exec` (`od`, `xxd`), whose output is cleaned only where it actually contains runs.

## Alternatives considered

- **Clean only in the email connector**, which was the original idea. Rejected: web pages, calendar invitations and command output carry the same padding and the same tag tricks, and one wrapper covers them all.
- **Clean inside `screenTools()`.** Rejected: agents with screening off would still get padded snippets and invisible tag text, though they read exactly the same results.
- **Drop tag characters along with the padding.** Rejected: that would erase real hidden instructions before the screener could see them. Marking them keeps them visible.
- **Also add blank fillers (U+2800, U+3164, U+180E, U+061C) and bidi controls (U+202A–202E, U+2066–2069) to the invisible set.** The owner chose the narrower rule: any space joins a run, but the set stays as listed.
- **Remove every invisible character.** Rejected: it would break emoji ZWJ sequences and Persian, Hebrew and Arabic text.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Single agent, Sonnet 5.5.** The work is one new pure module with its unit tests, two call sites (`chat.ts`, `scheduler.ts`), one line in `email.ts`, and a changelog entry. The tricky part is getting the regexes right, and the tests pin that down. No chunk is worth handing off, and nothing needs Opus-level interpretation.
