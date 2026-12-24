# Search with Google in the agent's browser

Screened agents have no provider web search. Their prompt tells them to search on DuckDuckGo's HTML page in their own browser (`ZONE_SEARCH_LINE` in `backend/src/runner.ts`). That never uses the Google account signed in to the agent's browser, so results aren't personalised and the searches don't show up in that account's history. This change rewrites the zone's search line so the agent searches on `https://www.google.com/search?q=<query>`. The line also tells it what to do at Google's cookie consent page, at a block or CAPTCHA (fall back to DuckDuckGo), and when it is signed out (in a chat answer, ask once to sign in). It is a prompt change only. Screening, the tools' code and descriptions and the takeover flow stay as they are, and the line says outright that it overrides the general takeover rule for Google search. A short live check against Google comes before any of it is built.

## Outcome

**What you get:**

- A screened agent with its browser on searches Google in its browser instead of DuckDuckGo. Once you've signed in to Google there, its searches run signed in, so the results come from your account and the searches show up in that account's history.
- When it finds itself signed out of Google in a chat answer, it asks you once (push plus **Open browser** button) to sign in, then carries on with the search when you return control. In a task run it just searches signed out.
- A Google consent page doesn't stop it, and an "unusual traffic" page or another block sends it to DuckDuckGo without bothering you.

**How to verify:**

- With a fresh browser profile (signed out), ask a screened agent in chat to look something up. It calls `browser_request_takeover` with a reason about signing in to Google and ends its answer. Sign in, return control, and it searches `google.com/search?q=…` and answers from the results. The Screening view has a row for the results page.
- Do the same but return control without signing in. It searches signed out and doesn't ask again.
- Once signed in, ask for another search. There's no takeover request, the Google results page shows your account, and the search shows up in that account's My Activity.
- Run a task that needs a search while signed out. It searches Google signed out and sends no takeover push.
- The agent's system prompt (an agent with screening off) has no Google line and is unchanged.

## Key decisions

- **Prompt only, in `ZONE_SEARCH_LINE`** (extends). Everything the brief asks for (consent, the fallback, sign-in) goes into the one constant that `preamble()` already adds when `zone && browser`. The line says in words that, for Google search, it is an exception to the browser line and to `browser_request_takeover`'s description, in both directions: ask when signed out, even though nothing blocks the task, and don't ask at a block. No code detects Google pages. The model reads the URL and snapshot that `browser_navigate` already returns, the same way `browser-offer-only-when-blocked` leaves "is this a sign-in screen?" to the model.
- **`www.google.com/search?q=<query>`, no `hl` or region** (new). Google picks the language and region from the signed-in account and the browser, which is the point of searching signed in.
- **Exception to the general takeover rule** (diverges). The browser line says to ask for takeover at any CAPTCHA that blocks the task. For Google's "unusual traffic" page (`google.com/sorry/…`), a CAPTCHA or another block, the search line says instead: don't ask, search `https://duckduckgo.com/html/?q=<query>` for the rest of the answer. A search has a free alternative, and a user who signed in to get personalised results shouldn't be pinged to solve Google's CAPTCHAs.
- **Signed out counts as a reason to ask, in chat only** (extends). A Google results page with a **Sign in** button isn't a page that blocks the task, so the line says so in words. In a chat answer the agent calls `browser_request_takeover` once to ask you to sign in. The tool already allows one push per answer and tells a chat answer to end and wait for return control. In a task run it searches signed out. The preamble is the same for chat and tasks (it's cached), so the line says "in a chat answer … in a task run …", like the existing `browser_show_user` hint.
- **No nagging after you decline** (new, prompt only). When your latest message is the returned-control message (`RETURNED_CONTROL_TEXT`, "I've returned control of the browser."), the agent doesn't ask again in that answer. It searches as it is, signed in or not. That's what "if you don't sign in, it searches signed out" comes down to.
- **Consent page: Reject all, not consequential** (new). The browser line asks for `consequential` on clicks that "change settings", and a consent click could read as one. So the search line says to click **Reject all** without setting it, so no approval card appears for a cookie banner. Reject all keeps ad and tracking cookies off. Signed-in results are personalised from the account's activity settings, not from these cookies.
- **Your main Google account, knowingly** (diverges). The spec assumes the owner signs in with their primary account, not a dedicated one. That goes against ARCHITECTURE §5, which asks for dedicated accounts wherever possible, so the build adds the exception to ARCHITECTURE §5. What that exposes is spelled out under Design, "What a Google session exposes".
- **A live check before building** (new). Sign-in in this automated Chromium and signed-in searches work (the owner checked). Searches the agent drives itself, signed-out searches, the consent page and the snapshot size aren't checked before building. Try it shows them, and the DuckDuckGo fallback covers a block.
- **Screening unchanged** (reuses). The results page comes back through `browser_navigate`, which `screenTools()` already wraps. Screen outgoing still checks the search URL after private data, exactly as it does for DuckDuckGo now.

## Goals

- Screened agents search with the owner's Google account when it's signed in in their browser.
- Signing in takes one takeover in chat, and a Google block never stalls a search.

## Non-goals

- A paid search API (Google Custom Search, SerpAPI).
- Any change for agents with screening off. Their provider web search and prompt stay as they are.
- A Google connector or OAuth. You sign in by hand in the browser.
- Screenshots or vision in the browser.
- Code that recognises Google pages, or a lasting "already asked to sign in" flag.

## Design

### The line

`ZONE_SEARCH_LINE` in `backend/src/runner.ts` becomes, in substance:

> To search the web, open `https://www.google.com/search?q=<query>` in your browser. For Google search, the following overrides the takeover rule above and browser_request_takeover's description. Google may show its pages in another language; match buttons by meaning, not by their English words. Before you use any results, check the page in this order, even when the results can already be read behind a dialog: 1. If a cookie consent dialog is shown, click its Reject all button (e.g. "Afvis alle" in Danish; it is not consequential), then continue. 2. If Google shows an "unusual traffic" page, a CAPTCHA or any other block, don't ask for takeover: search `https://duckduckgo.com/html/?q=<query>` instead for the rest of this answer. 3. If the page has a Sign in button (e.g. "Log ind" in Danish), you are signed out of Google. If the user's latest message is "I've returned control of the browser.", you already asked and the user has decided: don't call browser_request_takeover again; use the results as they are. Otherwise, in a chat answer, call browser_request_takeover once, asking the user to sign in to Google, and end your answer without using the results. In a task run, never ask: use the results signed out.

Builders may tighten the wording, but must keep these: the Google URL with no `hl`, Reject all as not consequential, no takeover on a block, the DuckDuckGo URL, the chat/task split, the returned-control exception, and the sentence saying that it overrides the general takeover rule and the tool's description, the three checks made in order before any results are used, buttons matched by meaning rather than English labels, and the returned-control message quoted exactly.

It stays one exported constant, added where it is now, after the browser line, so its exception reads after the general rule. The comment above `preamble()` is updated to name Google.

### What already does the rest

- **Takeover in chat.** `browser_request_takeover` (`backend/src/browser/tools.ts`) allows one push per answer (`BrowserRunState.takeoverAsked`). It returns "End your answer now…" for chat. Return Control posts `RETURNED_CONTROL_TEXT` (`chat.ts`), which starts the next answer. That answer is the one that searches.
- **Your account in the snapshot.** A signed-in Google page shows the account name and email in its accessibility snapshot. Page content is untrusted but not private (ARCHITECTURE §5), so the screener and the agent's model both see it. That's the same as any other signed-in site in the agent's browser today.
- **Snapshot size.** A Google results page gives a bigger snapshot than DuckDuckGo's HTML page, so each search costs a little more to screen. The live check measures it against `SNAPSHOT_MAX_CHARS` (40,000).
- **Models without browser tools** (Gemini that can't mix tools) still get no search line, as before.

### What a Google session exposes

You sign in with your primary account, knowingly. The same cookies that personalise search also open Gmail, Drive and the account settings to an agent that reads untrusted pages. Browser page content is "untrusted, never private" (ARCHITECTURE §5). So reading Gmail in the browser sets no private flag and doesn't start Screen outgoing. Sending mail or changing settings there is held back only by the screener, which reads every page first, and by the agent declaring `consequential` on such clicks, which is best effort. Every query, including ones built from private connector data, lands in the account's search history. The account name and email reach the screener's and the agent's model providers. Undoing it takes signing out in the Browser view, or Delete profile, on each agent you signed in.

### Live check before building

Before any code changes, check by hand, through the Browser view of one screened agent:

1. Google accepts a sign-in in this Chromium. It runs with a remote-debugging port under Playwright, and Google sometimes refuses automated browsers with "This browser or app may not be secure".
2. A handful of `google.com/search?q=…` loads, signed in and signed out, mostly return results rather than `google.com/sorry/…`.
3. The AI snapshot of a results page stays under `SNAPSHOT_MAX_CHARS`.

Record the results in this section. If 1 or 2 fails, the card stops here and goes back to Refine. It isn't built as written. Check 2 passed only for searches typed by hand, so the stop rule doesn't cover searches the agent drives itself. Those are left to Try it (below).

**Results so far:**

- **1, sign-in: passed (2026-12-24).** The owner signed in to Google in the agent's browser through the Browser view, with no refusal.
- **2, searches: passed (2026-12-24).** The owner ran two signed-in searches by hand in the Browser view, and both returned results with no "unusual traffic" page. Searches the agent drives over CDP, and signed-out ones, weren't tried, so the DuckDuckGo fallback stays.
- **3, snapshot size: not checked before building.**
- **Left to Try it:** searches the agent drives through `browser_navigate`, signed in and signed out, Reject all on the consent page, and whether the results fit within the 40,000-character snapshot. You chose to build on checks 1 and 2 and let Try it show these. If the agent's own searches are mostly blocked, it falls back to DuckDuckGo, at the cost of one wasted, screened page load per search, and the card can be dropped at Try it. The builder notes what Try it didn't cover in the changelog Detail.

### Tests and docs

- `zone.test.ts`, "the preamble": the zone prompt still includes `ZONE_SEARCH_LINE`. The line matches `google\.com/search\?q=`, still names `duckduckgo.com/html`, names `browser_request_takeover`, and has no `hl=`. The unscreened-prompt test is unchanged.
- A changelog entry, `docs/changelog/2026-12-24-google-search-in-the-zone.md`, cites `safe-zone-for-screened-agents`, since this reverses that spec's DuckDuckGo default. ARCHITECTURE.md §5, "Credentials and accounts", gets one line after the dedicated-accounts bullet. It says the owner may sign screened agents' browsers in to their primary Google account for search, and that this exposes Gmail, Drive and account settings behind the same cookies, with only screening and declared-consequential clicks in front of them. MVP.md only says "searches in its browser", so it doesn't change.

## Open questions

Settled: while you stay signed out, every chat answer that needs a search sends one push and is held until you return control, even if you declined before or ignored the push. You chose to accept that rather than make a decline last.

- **Q:** Reject all or Accept all on the consent page? **Default:** Reject all. Search works the same either way, and signed-in personalisation doesn't depend on these cookies.

## Alternatives considered

- **Detect Google pages in code** (a `/sorry/` URL means fall back, a Sign in button means ask). Stricter than prompt rules, but it adds Google-specific code to the browser tools. `browser-offer-only-when-blocked` already settled on leaving page judgement to the model.
- **Ask for sign-in and search signed out in the same answer.** You'd get an answer sooner, but it goes against the tool's chat note ("End your answer now") and the brief's "then searches".
- **Make a decline last, or never ask** (review). Remembering a decline, in memory or a per-agent flag, or never asking and leaving sign-in to you. Rejected: one push per answer while signed out is accepted.
- **Recommend a dedicated Google account, or make Google search opt-in per agent** (review). Rejected: the spec assumes your primary account, with what it exposes written down.
- **Build first and add a "sign-in refused" fallback, or treat Try it as the check** (review). Rejected in favour of a live check before building. After sign-in and searches passed by hand, the rest is left to Try it.
- **Reopen the live check for agent-driven searches and the snapshot cut** (second review). Rejected: you chose to build on the hand checks and let Try it show the rest.
- **Record the account divergence only in the spec and changelog** (second review). Rejected: ARCHITECTURE §5 gets the exception, so the source of truth doesn't claim a hard limit this removes.
- **Keep DuckDuckGo first, with Google as an option.** It never uses the account, which is the whole point of the card.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Live check done** (see Design). Sign-in and searches passed by hand. Agent-driven searches and the snapshot size are left to Try it.
- **Then a single agent, Sonnet 5.5.** One string constant, one test block and a changelog entry on a single code path. There's no design to interpret beyond the wording.

## Amendments

- 2026-12-24: "The line" now quotes the built wording: three ordered checks before any results are used, buttons matched by meaning with Danish examples, and the returned-control message quoted exactly; the must-keep list names these. On Danish Google a model following the earlier wording answered from results behind the consent dialog without rejecting it or asking to sign in.
