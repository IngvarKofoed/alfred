# Screened agents search Google in their browser

Screened agents now search `google.com/search?q=` in their own browser, signed in when the owner has
signed in to Google there. A block, CAPTCHA or "unusual traffic" page falls back to DuckDuckGo for
the rest of the answer. While signed out, a chat answer asks once to sign in; a task run just searches.
Reverses the DuckDuckGo default of `safe-zone-for-screened-agents`. Spec:
`docs/specs/2026-12-24-search-with-google-in-the-agent-s-browse.md`.

## Detail
- Prompt only (`ZONE_SEARCH_LINE`). No code detects Google pages: rejected, in line with
  `browser-offer-only-when-blocked`, which leaves page judgement to the model.
- Exception to ARCHITECTURE §5 (dedicated accounts): the owner signs in with a primary account. That
  exposes Gmail, Drive and account settings behind the same cookies, search history (including
  queries built from private data), and the account name and email to the screener's and agent's
  model providers. Page content is untrusted, not private, so reading Gmail sets no private flag.
- Accepted: one push per chat answer while signed out; a decline doesn't last.
- The line is an ordered check (consent, block, signed out) to run before using any results, and
  matches buttons by meaning, with Danish examples ("Afvis alle", "Log ind"). The first wording named
  only "Reject all" and "Sign in": on Danish Google, gpt-6-luna at low read the results behind the
  consent dialog and never asked to sign in. The returned-control exception quotes the exact message,
  since a looser wording re-asked about 1 in 3 times. Checked against gpt-6-luna (low), gpt-5.6 and
  two Gemini models with a mocked Danish results page, not a live one.
- Consent page: Reject all, and not marked consequential, so no approval card for a cookie banner.
- Not verified: agent-driven searches over CDP, signed in and signed out; the consent-page click;
  whether a results page fits `SNAPSHOT_MAX_CHARS` (40,000). Left to Try it.
