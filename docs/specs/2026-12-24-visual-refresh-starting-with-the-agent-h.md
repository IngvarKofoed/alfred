# Visual refresh, starting with the agent header

The web app has grown piece by piece and has no clear look, and the agent header is the worst of
it: at 390px it puts back, the name with its model line, and Chat, Tasks, Memory, Browser and
Settings in one row, so the name gets cut off and the links crowd together. This change gives the
app one visual direction, "night butler" (ink-blue surfaces, cream text, one brass accent taken
from the icon's bow tie, a grotesk display face for names and titles), and replaces the agent
header's link row with a view menu on the phone and tabs on desktop. The approved mockup in
`docs/mockups/header-for-agents-1fcdb6/` (`index.html`, `styles.css`, `app.js`) is the look: where
this spec and the mockup disagree on a visual detail, the mockup wins; on behaviour, this spec and
the current app win. Frontend only; no view gains or loses anything it does or shows.

## Outcome

**What you get:**

- At 390px in the installed app, an agent's header shows back, a coloured monogram, the full-width
  name and the model line, with one "Chat ▾"-style button on the right that opens a sheet listing
  Chat, Tasks (with its count), Memory, Browser (only while on) and Settings.
- On desktop, the same views are tabs on the right of the agent header, with a brass underline on
  the current one.
- Every screen (agent list, Chat, Tasks, Memory, Browser, Settings, Approvals, Usage, New agent)
  in the new palette, type and spacing, with 44px tap targets for navigation.
- Tapping the monogram or name goes to Chat from any agent view; the model line goes to Settings
  from any agent view.

**How to verify:**

- At 390px open an agent with a long name ("Lisbon trip planner and booking helper"): the name
  ellipsizes on one line and the model line is readable under it; tap the view button, pick
  Memory, and the sheet closes on the Memory view with the button now reading "Memory ▾".
- Turn the agent's browser off in Settings: without leaving Settings, Browser is gone from the
  desktop tabs and from the sheet; turn it on: it is back at once. An agent with active tasks shows the count next to Tasks in the sheet and tabs.
- On every route at 390px, scroll the content: the header stays pinned and opaque, and the
  `theme-color` meta equals the background colour of the header at the top.
- At 1280px the sidebar, tabs and content match the mockup's Desktop view; unread dots and the
  pending-approvals count still appear in the sidebar.

## Key decisions

- **Mockup as the visual source** (new). The spec names tokens and structure; exact sizes, radii
  and spacing come from the mockup's `styles.css`. Keeps the spec short and the build honest.
- **Palette stays in `index.html`'s inline `<style>`** (reuses). New values replace the old ones
  there (`--bg #12161d`, `--panel #191e27`, `--panel-2 #222935`, `--border #2b3340`, `--text
  #ece7dc`, `--muted #8f97a4`, `--accent #d1ab55`, `--accent-text #1c1505`, `--danger #ef7d78`,
  `--user #232d3b`, plus a new `--accent-soft`), so the theme-color script still reads them before
  first paint (`ios-status-bar-header`). Radius, font and tap-size tokens go in `styles.css`.
  `manifest.webmanifest` `background_color`/`theme_color` move to the new `--bg`.
- **Phone: view menu as a bottom sheet in a `<dialog>`** (extends). The owner picked option C. The
  sheet uses `showModal()` like `unlock-dialog` and `files-dialog`, which gives Escape, focus
  trapping and a backdrop for free; it also closes on backdrop tap, on any `hashchange`, on any
  click of a sheet item (so tapping the current view doesn't leave it looking stuck), and when the
  720px media query stops matching (its button is hidden on desktop).
- **Desktop: tabs, same component** (new). One `AgentHeader` renders both the tab `nav` and the
  view button; CSS at the existing 720px breakpoint shows one or the other. One list of views
  (`agentViews()`) feeds both, so the Tasks count and the Browser rule can't drift apart.
- **Model line on every agent view, name links to Chat** (diverges). Today the model label shows
  only on Chat and there's a separate "Chat" link elsewhere. The new header always shows it, and
  the monogram and name are the way back to Chat (the owner asked for this in the mockup chat).
  Chat stays in the sheet and tabs too.
- **Monogram colour from the agent id** (new). A small hash of `agent.id` picks a hue,
  `hsl(h 45% 68%)` with ink text, as in the mockup. No stored field, so no backend change; the
  colour stays put when the agent is renamed.
- **Self-hosted Schibsted Grotesk via `@fontsource/schibsted-grotesk`** (new dependency). Weights
  500/600/700, imported in `main.tsx`, used only for names, titles and big numbers
  (`--font-name`); body stays `system-ui`. Self-hosted because the app must not call Google Fonts
  (tailnet-only, no third-party requests).
- **One shared browser state per agent** (extends). `useBrowserState` in `browserState.ts` keeps
  a per-agent store at module level that every hook instance subscribes to
  (`useSyncExternalStore`), so the Settings Browser section's toggle, `BrowserView` and the header
  see the same state, and turning the browser on or off updates the tabs and sheet at once. The
  hook's signature and its drop-stale-replies rule stay; only where the state lives changes.
- **Unmocked surfaces: new tokens, nearest pattern, no layout change** (new). Anything the mockup
  doesn't draw takes the new colours, type and radii and the nearest mockup pattern (card, field,
  button, badge, plain header), and keeps its current layout. The content widths stay as they are
  (852px for Tasks and the composer, 820px for messages); the mockup's ~760px is not adopted.
- **Inline SVG icons in one `icons.tsx`** (new). The mockup's ~10 stroke icons as tiny
  components. No icon library for ten glyphs.
- **`theme-color` treats Approvals and Usage as main panes** (extends). The inline script now
  gives `--panel` only for the real home route at phone width; today `#/approvals` and `#/usage`
  get `--panel` while their header is `--bg`. Its route parsing mirrors `parseRoute` in `App.tsx`.

## Goals

- One visual direction applied to every screen, phone first.
- An agent header where the name and model line are readable at 390px and every view is one tap
  on a 44px target away (two with the menu).
- Keep the iOS status-bar fix: an opaque sticky header on every screen, `theme-color` per route.

## Non-goals

- New views, destinations or features; changing what any view does or shows.
- Backend or API changes (the monogram hue is computed in the browser).
- A light theme; the app stays dark-only (`color-scheme: dark`).
- A new app icon; `icon.svg` and the PNGs stay as they are.

## Design

### Tokens and type

`index.html` holds the colour palette (above). `styles.css` gains `--font-name`, `--font-body`,
`--font-mono`, `--r-sm: 8px`, `--r-md: 14px` and `--tap: 44px`, and replaces scattered literal
radii and font stacks with them. Names, page titles, card titles and the Usage total use
`--font-name` at 600–700 with slight negative letter-spacing; everything else is `--font-body`.
The brass accent is for the current tab, the primary button, counts that need attention
(pending approvals, `.count.hot`), unread dots, links and focus rings; it is not a fill colour for
large areas. Approval cards get a faint brass border so they stand out in the chat.

### Agent header (`App.tsx`)

The agent branch of `<main>` renders a new `AgentHeader` in place of today's `.main-header` row:

```
<header class="main-header with-tabs">       sticky, opaque, --bg
  row: back(‹, phone only) · Monogram · name (→ #/a/<id>) / ModelLabel (→ settings)
       · view button "<Current> [count] ▾" (phone only)
  nav.tabs: Chat · Tasks [n] · Memory · [Browser] · Settings   (desktop only)
</header>
```

- `agentViews(agent, activeTasks, browserOn, view)` returns the list. Browser is included when the
  browser is on or the current view is `browser`, today's `BrowserLink` rule; the
  `useBrowserState` hook and its refresh-on-view-change move into `AgentHeader`, reading the shared
  per-agent state (see Key decisions), so a toggle in Settings shows up without a refresh.
- Current view is `aria-current="page"` on the tab and the sheet item. The view button has
  `aria-haspopup="dialog"` and a label naming the current view.
- `ModelLabel` keeps its text, title and aria-label; it's now shown on every agent view.
- The sheet (`ViewMenu`) shows the monogram and name at the top, then one 52px row per view with
  its icon and, for Tasks, the count; it pads for the home indicator like the composer does.

### Other headers and the sidebar

All other `.main-header`s (Approvals, Usage, New agent) become the mockup's plain header: back on
the phone, then the title in `--font-name`. They stay sticky and opaque, `z-index: 10`. The back
link becomes a 44px target with a chevron icon instead of the `‹` glyph.

The sidebar header shows the icon (`/icon.svg`, 34px), "Alfred" with the version under it, and New
agent. The list becomes rows (`.row`): Approvals and Usage with a glyph tile and chevron (pending
count as `.count.hot`), then an "Agents" label and one row per agent with its monogram, name,
model and the unread dot. The notifications button stays at the bottom. Sidebar width 280px.

### Content screens

Mostly CSS against the existing class names, so the TSX churn stays in `App.tsx` and the new
components. Where the mockup needs markup, it's presentational only:

- **Chat:** user bubbles get the asymmetric radius; activity rows get a small dot; the composer
  becomes a rounded field and button. The iOS composer padding rule stays.
- **Tasks, Memory, Settings (incl. Computer, Browser, connectors):** today's content widths,
  cards on `--r-md`, section titles in `--font-name`, badges with
  `--accent-soft` for active/running.
- **Approvals:** each card's origin line gains the agent's monogram.
- **Usage:** each per-agent card's head gains the monogram; the total in `--font-name`.
- **Browser view:** restyled bar and screen frame only; noVNC and the keyboard are untouched.
- **Everything the mockup doesn't draw** (the Files and Unlock dialogs, connector forms, task
  details and run history, memory change history, the phone keyboard row, reasoning and activity
  parts, compaction dividers, notices, errors, the notifications button) follows the
  unmocked-surfaces rule in Key decisions: new tokens and the nearest pattern, same layout.

### Docs and changelog

`docs/MVP.md`'s Web app section (screen 3, Chat) is updated: the active model and level show in
the header of every agent view, not only Chat, and an agent's views are reached by tabs on desktop
and the view menu on the phone.

One changelog entry, `docs/changelog/2026-12-24-night-butler-look.md`, citing `ios-status-bar-header` for
the palette location and the theme-color change, and recording the device-check status.

## Open questions

- **Q:** Should the sheet also be reachable by swiping, or only by tapping the button?
  **Default:** tap only; a swipe gesture would fight the browser view's touch input.
- **Q:** Fontsource package, or commit the three `.woff2` files to `frontend/public/fonts`?
  **Default:** the Fontsource package; it keeps the files versioned and Vite hashes them.
- **Q:** Should the monogram use the first letter of the name, or two initials for multi-word
  names? **Default:** first letter, as in the mockup.

## Alternatives considered

- **Tab row under the name (A) and bottom bar (B).** Shown in the mockup; the owner chose the menu
  (C) for the phone.
- **Container queries like the mockup.** The app already breaks at 720px with a media query that
  the theme-color script duplicates; switching would add a second mechanism for no gain.
- **Refresh the header's browser state when the sheet opens** instead of sharing one state.
  Rejected: desktop tabs on Settings would still be stale until you leave.
- **Listing every unmocked surface's look, or leaving content screens for a later change.**
  Rejected for one rule (new tokens, nearest pattern, same layout) that covers them all.
- **The mockup's ~760px column.** Rejected: it would change layout the mockup never showed.
- **A stored colour per agent.** Would need a schema change and a Settings field; out of scope.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Multi-agent: the lead plus 2 chunks, in sequence.** The lead (Opus 5.5) does tokens in
  `index.html`/`styles.css`, the font, `icons.tsx`, `Monogram`, `AgentHeader`/`ViewMenu`, the
  sidebar and the theme-color fix in `App.tsx` and `index.html`, and the shared state in `browserState.ts`. Then one Sonnet 5.5 subagent
  restyles the content screens (Chat, Tasks, Memory, Settings and its sections, Approvals, Usage,
  Browser view) against the mockup, since it all lands in `styles.css` and can't run in parallel
  with the lead. Last, a Sonnet 5.5 checker screenshots every route at 390px and 1280px with
  Playwright against the mockup and the Outcome bullets, and checks the unmocked surfaces for
  old colours and changed layout.
