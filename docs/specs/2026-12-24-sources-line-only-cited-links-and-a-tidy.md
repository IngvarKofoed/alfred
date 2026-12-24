# Sources line: only cited links, and a tidy layout on the phone

The Sources line under an answer should list the links the answer relied on. For Claude it already does: `AnswerCollector` in `backend/src/activity.ts` takes Anthropic's citations from `text-end`, plus pages read. For every other provider it takes every `source` stream part, and with `@ai-sdk/openai` 4.x those include every search result (`web_search_call.action.sources`, asked for by default). A GPT answer about "DR breaking" lists about 20 links it never cited. This change applies Claude's rule to every provider: cited links plus pages read. The same shorter list feeds the `[Sources used: …]` history line. The web app's Sources line also gets a layout that works on a phone: the label never shrinks, each site shows once, and past three sites the rest sit behind "+N more".

## Outcome

**What you get:**

- A GPT answer's Sources line holds only the links its text cites and the pages read with `fetch_page` or `urlContext`. In the DR / TV 2 example, that's DR and TV 2.
- Gemini follows the same rule: a source counts only if part of the answer's text is grounded on it.
- On a 320 px phone, "Sources" stays on one line, beside the links. Each site shows once, linking to its first page. More than three sites show as three links and a "+N more" button that reveals the rest.
- Later turns send the model the same short list, with full URLs, in the `[Sources used: …]` line.

**How to verify:**

- Ask a GPT agent with web search on "What's breaking news on DR and TV 2 right now?" The Sources line lists only sites the text cites or pages it read. No play.google.com, reddit or arcadiagames.net unless the answer cites them.
- Ask a Gemini agent the same question. Every listed source appears among the answer's grounding supports. An answer with no grounded text and no page read has no Sources line.
- Open an old saved answer with many reddit and youtube links on a phone (or a 320 px window). "Sources" reads as one word. reddit.com and youtube.com appear once each. After three sites a "+N more" button shows, and tapping it reveals the rest.
- A Claude answer stores the same source list as before this change (the history line sent to the model is unchanged). On screen it gets the same one-link-per-site grouping as every other provider, so two pages from one site show as one link.

## Key decisions

- **One rule for every provider: cited plus read** (extends). `get sources` drops the `provider === 'anthropic'` branch. Every provider uses `citedSources`, which come from `text-end` `citations`, plus `readSources`. `@ai-sdk/openai` already puts `url_citation` annotations on `text-end` as `citations`. That is the same field we read for Anthropic, so OpenAI needs no new code path.
- **Raw `source` parts no longer count for the list** (breaking, internal). `emittedSources` goes away for OpenAI and Anthropic. That matters because the provider skips its fallback `url_citation` source parts whenever action sources exist. Source parts still count as "web content received" in `runner.ts` for the memory guard and screening, and that stays unchanged: an uncited search result is still content the model read.
- **Gemini: filter by grounding supports** (new). `@ai-sdk/google` emits one `source` per `groundingChunk` and puts no `citations` on `text-end`. Its `finish-step` `providerMetadata.google.groundingMetadata` carries `groundingChunks` and `groundingSupports[].groundingChunkIndices`. For Google, the collector reads the URL and title of each chunk a support points at straight from `groundingChunks`, not from the source parts. If a step's metadata has chunks but no supports field at all, it keeps the step's source parts, so grounding never silently disappears. The build confirms this shape against a live Gemini answer before relying on it.
- **Stored data unchanged** (reuses). `messages.sources` and the `data-sources` part keep their `{ url, title? }[]` shape and keep every distinct URL. Collapsing to one link per site happens only in the UI. The history line (`history.ts` `toModelMessage`) keeps full URLs, as before.
- **One link per site, by hostname without `www.`** (new, UI only). The first source of a site sets both its link and its label, which is the source's title or else the bare hostname. One exception: Google's `vertexaisearch.cloud.google.com/grounding-api-redirect/` URLs are grouped by their title, which Gemini sets to the site's domain. Grouping them by hostname would fold every Gemini source into one link. A redirect URL with no title (`title` is optional) is keyed by its full URL, so it stays its own entry, and is labelled "a Google search result", the same fallback `history.ts` `sourceLabel` uses.
- **Label inline, never shrinking** (diverges from the current CSS). `.sources` becomes one wrapping flex row. The label gets `flex-shrink: 0` and `white-space: nowrap`, the `ul` gets `display: contents` so its items wrap with the label, and each link truncates with an ellipsis. This is the layout the person chose in the mockup, over putting the label on its own line.
- **Old answers keep their stored lists** (reuses). Nothing is rewritten. They get the new layout and per-site grouping because those are frontend-only.

## Goals

- The Sources line, and the history line built from it, mean "links this answer relied on" on every provider.
- The line reads cleanly on a narrow phone.

## Non-goals

- Rewriting sources of answers already saved.
- Changing search, `fetch_page`, `urlContext` or which tools a model gets. `includeWebSearchSources` stays at its default, because the search rows and the web-content guard still use those parts.
- Inline citation markers in the answer text.

## Design

### Backend: `backend/src/activity.ts`

- `text-end`: unchanged. It pushes `url` citations into `citedSources` for every provider, so OpenAI's `url_citation`s now land there too.
- `source`: kept only for Google. Source parts are buffered per step in a `stepSources` list, which serves only the fallback below. Other providers ignore them.
- `finish-step` (Google only): read `providerMetadata?.google?.groundingMetadata`. Collect the indices named in `groundingSupports[].groundingChunkIndices`, look up each `groundingChunks[i]`, and push its `web.uri` and `web.title` straight into `citedSources`. Chunks without a `web` entry are skipped. Don't index into the buffered source parts by position. `@ai-sdk/google` 4.0.148 (`extractSources`) also emits sources for `image`, `maps` and `retrievedContext` chunks, skips URLs it already emitted earlier in the stream, and emits from every streamed chunk's metadata, so position *i* in the buffer isn't chunk *i*. Clear `stepSources` after each step. With no `groundingMetadata`, or no `groundingSupports` key, keep all of the step's buffered sources (fallback).
- `get sources`: `[...earlierSources, ...citedSources, ...readSources]`, deduped by URL as today. The constructor's `provider` argument stays, since it now picks the Google path, and its doc comment changes to match.

`runner.ts` already passes every chunk to the collector. It must also pass `finish-step` if it doesn't today. Its own `source`-means-web-content checks are unchanged.

### Frontend: `frontend/src/AnswerParts.tsx` and `styles.css`

A small `siteKey(source)` helper gives the hostname without `www.`. For a Google redirect URL it gives the title, or the full URL when there's no title; such an untitled link is labelled "a Google search result". `AnswerParts` groups the collected sources by `siteKey`, keeping the first of each. It renders the first 3 and, when there are more, a `<button className="more">+N more</button>` as the last item. Tapping it shows all, held in local state with no collapse back. The link text is `title || hostname-without-www`.

CSS, replacing the three `.sources` rules:

```css
.sources { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.1rem 0.8rem; font-size: 0.85rem; margin-top: 0.6rem; }
.sources > span { flex-shrink: 0; color: var(--muted); white-space: nowrap; }
.sources ul { display: contents; }
.sources li { list-style: none; min-width: 0; max-width: 100%; }
.sources li a { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sources .more { padding: 0; min-height: 0; border: 0; background: none; color: var(--muted); font-size: inherit; text-decoration: underline dotted; text-underline-offset: 3px; }
```

These rules come from the mockup's `app.css` in this card's worktree, which isn't committed.

### Docs

- `docs/specs/2026-12-22-web-access.md`, decision "Sources are the links the answer used": correct the OpenAI/Google sentence to say that every provider uses the links its text cites (Google: grounding supports), and that raw source parts include uncited search results.
- `docs/changelog/2026-12-24-cited-sources-only.md`, citing `web-access`.

## Open questions

- **Q:** Should "+N more" collapse again after it's tapped? **Default:** no. The list stays open until the chat re-renders, as in the mockup.
- **Q:** If a GPT answer searches but cites nothing and reads no page, should it show no Sources line? **Default:** yes, no line. An answer with no citations relied on no link we can name.

## Alternatives considered

- **Turn off `includeWebSearchSources`** so OpenAI falls back to emitting its `url_citation`s as source parts. Rejected: it changes what the provider returns, which is out of scope. It would still leave Gemini, and it relies on a fallback path in the provider.
- **Label on its own line** above the links. Shown in the mockup and passed over for the inline, non-shrinking label.
- **Dedupe per site in the stored list.** Rejected: the history line should keep the exact pages, and old answers would still need the UI grouping anyway.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Single agent, Opus 5.5.** The backend change is small but has to be checked against live OpenAI and Gemini streams (the grounding-index mapping). The frontend part is two files whose design is already settled. Altogether it's about four files and two doc edits, with no chunk worth handing off.

## Amendments

- 2026-12-24: How to verify, Claude bullet, now says the stored list and history line are unchanged while the screen groups per site like every provider. The old wording read as if the on-screen links were unchanged, which the one-link-per-site rule doesn't allow.
