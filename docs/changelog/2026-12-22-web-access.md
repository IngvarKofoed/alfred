# Agents can search the web and read pages

Built docs/specs/2026-12-22-web-access.md. Agents with Web access (on by default) get
their provider's own search plus our `fetch_page` (or Google's `urlContext` on Gemini
models that can't combine tools). Answers can take up to 20 steps; the chat shows a
"Searched"/"Read" row per tool call and the links the answer used.

## Detail
- `backend/src/activity.ts` is the one place that knows how each provider reports tool
  calls (`web_search` key, Google `server:<TYPE>`, OpenAI's query in the result's
  `action`). It produces `data-activity` parts, the model-facing text (all steps joined),
  and the sources: Anthropic's citations, or the sources other providers emit, plus pages
  read. Anthropic's per-result source events are deliberately ignored (dozens per search).
- Stored `messages.parts` never hold tool outputs (page text, encrypted search results),
  so full tool replay (spec Option B) only works for answers saved after such a change.
- Every user message sent to the model starts with `[Sent <time>, <TZ>]` from its
  `createdAt`, instead of a time in the system prompt, so earlier turns never change and
  provider prompt caching keeps working. TZ comes from `.env` (`TZ=Europe/Copenhagen`).
- The last allowed step runs with tools off (`prepareStep`), so answers end with text.
- `fetch_page` only connects to globally routable unicast addresses, checked at connect
  time (undici `connect.lookup`), on every redirect, with mapped/embedded IPv4 unwrapped.
  It does not stop exfiltration to a public URL (spec non-goal).
