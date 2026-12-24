# Night butler look, and an agent header with tabs and a view menu

The web app has one look: ink-blue surfaces, cream text, one brass accent from the icon's bow
tie, and Schibsted Grotesk for names, titles and big numbers. An agent's header now shows back,
a coloured monogram, the name (to Chat) and the model line (to Settings) on every agent view; its
views are tabs on desktop and a "Chat ▾" view menu (a bottom sheet) on the phone, so the name is
no longer squeezed out at 390px.

## Detail
- The palette still lives in the inline `<style>` in `index.html`, so the theme-color script
  reads it before first paint (`ios-status-bar-header`). Radius, font and tap-size tokens
  (`--r-sm`, `--r-md`, `--font-name`, `--font-body`, `--font-mono`, `--tap`) are in `styles.css`.
- theme-color change (revisits `ios-status-bar-header`): `--panel` is now used only for the real
  home route at phone width. `#/approvals` and `#/usage` get `--bg`, like their headers; before,
  their status bar was `--panel` over a `--bg` header. The rule is `isHomeRoute` in
  `src/themeColor.ts`; the inline script carries a copy, and `themeColor.test.ts` evaluates the
  inline copy against it so the two can't drift.
- Shared browser state: `useBrowserState` keeps one store per agent at module level
  (`useSyncExternalStore`), so the Settings Browser toggle, the Browser view and the header see
  one state and the Browser tab and menu item appear and disappear at once. The drop-stale-replies
  rule is now shared across hook instances. Rejected: refreshing the header when the menu opens
  (desktop tabs on Settings would stay stale).
- One list (`agentViews` in `src/agentViews.ts`) feeds both the tabs and the menu. The menu is a
  `<dialog>` opened with `showModal()`; it closes on Escape, backdrop tap, any item tap, any
  `hashchange`, and when the 720px media query stops matching.
- Monogram colour is a hash of `agent.id` (`monogramHue`), not stored, so it survives a rename and
  needs no backend change.
- Font self-hosted with `@fontsource/schibsted-grotesk` (weights 500/600/700, hashed by Vite):
  the app makes no third-party requests (tailnet-only). Body text stays `system-ui`.
- Unmocked surfaces rule: anything the mockup (`docs/mockups/header-for-agents-1fcdb6/`) doesn't
  draw takes the new tokens and the nearest mockup pattern with no layout change. Content widths
  stay 852px (Tasks, composer) and 820px (messages); the mockup's ~760px column was not adopted.
- Frontend unit tests now exist: `npm test -w frontend` (`tsx --test`, pure modules only).
- Verified in desktop Chrome (Playwright) at 390px and 1280px: name ellipsis, sheet open and
  every close path, tabs with the brass underline, the Browser tab following the Settings toggle
  without navigation, 44px+ nav targets, theme-color equal to the top header on every route, no
  Google Fonts request. Tasks counts, unread dots, pending approvals and the browser state were
  mocked by request interception (no LLM or container), and Chat, Tasks, Memory and Usage had too
  little content to scroll, so header pinning was exercised only on Settings, New agent and Approvals.
- Known difference from the mockup: the app's root font is 15px (the mockup's rem is 16px), so
  rem-based sizes such as the agent name come out about 6% smaller. Kept, to leave every other
  screen's sizing as it was.
- Device check: Safari and a real iPhone (installed app, status bar colour, the sheet's
  home-indicator padding) were not exercised; the owner's device check is pending.
