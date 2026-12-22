# Solid, header-coloured status bar in the installed iOS app

iOS now draws a solid status bar in the header's colour in the installed app, instead of a
blurred strip. Both parts are needed: the meta tags alone still blurred on iOS 27, because
iOS 26+ samples the pinned top element, so every screen now has an opaque sticky header.

## Detail
- Reverses the edge-to-edge setup from `tailnet-https-dev-and-pwa`: no `viewport-fit=cover`,
  `apple-mobile-web-app-status-bar-style` is `default`, and `body` no longer pads for
  `env(safe-area-inset-top)`.
- `theme-color` rule: viewport at most 720px and the home route gives `--panel`, everything
  else `--bg`. An inline script in `index.html` sets it on load, `hashchange` and media changes.
- The 720px breakpoint is duplicated in that script and the `@media (max-width: 720px)` block
  in `styles.css`; each has a comment pointing to the other.
- The palette now lives in the inline `<style>` in `index.html` so the script can read it
  before first paint; `styles.css` no longer defines it.
- `#/new` now has a `.main-header` (back link and "New agent"); the form drops its own heading there.
- Accepted loading-screen mismatch: home at phone width while loading or on a load error shows
  a `--panel` status bar over a `--bg` screen.
- Named fallbacks if iOS ignores the sticky header: first `position: fixed` headers with
  matching top padding on the panes, then a solid `body` colour in the header colour. A bottom
  floor for the home bar is added only if content is seen hiding behind it.
- Verified in desktop Chrome (Playwright) only: theme-color per route on direct load and hash
  navigation, the flip across 720px, opaque sticky headers at 390px, and 1280px layout identical
  to main apart from the new header on `#/new`. Safari and iOS were not exercised.
- Device check: pending. The sticky header shipped, with no fallback applied; the owner's iPhone
  check (iOS 26/27, installed app, light and dark appearance) is not yet confirmed.
