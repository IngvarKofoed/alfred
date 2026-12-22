# iOS header fix: solid top under the clock

In the installed iPhone app the strip under the clock is blurred. `frontend/index.html`
asks for `viewport-fit=cover` with status-bar-style `black-translucent`, and
`styles.css` pads `body` with `env(safe-area-inset-top)`. iOS 26+ then draws its own
blurred top edge over whatever scrolls under it. Changing the meta tags alone still
blurs on iOS 27, so the fix has two parts. First, iOS draws the status bar itself
(`status-bar-style default`, no `viewport-fit=cover`, no top inset padding), coloured
by a `theme-color` that follows the header at the top. Second, every screen gets an
opaque header pinned to the top edge, which iOS 26+ samples for the top colour.

## Outcome

**What you get:**

- In the installed iPhone app, the area under the clock is a solid colour that matches
  the header below it on every screen: agent list (`--panel`), and chat, tasks, memory,
  settings and new agent (`--bg`).
- Nothing sits behind the home bar: the composer, the enable-notifications bar and the
  bottom of the Tasks and Memory lists keep their existing
  `env(safe-area-inset-bottom)` padding, confirmed on the iPhone.
- Desktop and mobile Safari in a normal tab look as before, apart from the browser
  chrome tint following the header colour.

**How to verify:**

- In a desktop browser at phone width, walk agent list → chat → tasks → memory →
  settings → new agent: each shows a header at the top with an opaque background, and
  `<meta name="theme-color">` reads `#1d2027` on the agent list and `#16181d` on the
  others (check in devtools). Load each URL directly too, not just by navigating.
- At desktop width the layout and spacing look the same as before this change.
- Regression check: focus a field low on the Settings form on a phone; it scrolls into
  view below the header, not under it.
- The owner, on their iPhone (iOS 26/27, installed app), confirms the top under the
  clock is solid on every screen and nothing hides behind the home bar, and that the
  clock and status icons are readable on every screen with the phone in both light and
  dark appearance (`default` lets iOS pick their colour; the app is dark-only). This
  gates shipping.

## Key decisions

- **iOS draws the status bar** (diverges). `status-bar-style default` and no
  `viewport-fit=cover` replace the edge-to-edge setup the
  `tailnet-https-dev-and-pwa` work introduced. Edge-to-edge is what invites iOS 26+ to
  blur the top; we give up drawing under the clock in exchange for a solid one.
- **Palette moves into the inline `<style>` in `index.html`** (extends). The `:root`
  colour variables move out of `styles.css` into the inline block that already sets
  `html { background }`. The theme-color script then reads them with
  `getComputedStyle` before first paint, which it couldn't do from the Vite-bundled
  stylesheet (not yet loaded, and not a separate file in dev). One place holds the
  colours; a light theme later adds a `prefers-color-scheme: light` block there.
- **One inline script owns `theme-color`** (new). It sets the colour on load and on
  `hashchange`, and on changes to `(prefers-color-scheme: dark)` and
  `(max-width: 720px)`. Routing is hash-only, so the script sees every screen change
  without React. Nothing in `App.tsx` touches the meta tag.
- **Rule for the top colour** (new). Narrow viewport (≤720px) and the home route →
  `--panel` (the sidebar header is what's on top); everything else → `--bg`. On
  desktop the wider main pane's colour wins.
- **Headers are opaque and pinned, at their natural heights** (extends).
  `.sidebar header` and `.main-header` get `position: sticky; top: 0`, an explicit
  background (`--panel` and `--bg`) and `z-index: 10`. Heights stay as today. No
  `--header-height` and no `scroll-padding-top`: only the inner panes scroll, and they
  already start below the header.
- **Named fallback if iOS ignores the sticky header** (new). The document never
  scrolls, so `sticky` changes nothing on screen, and whether iOS samples a header that
  is never "stuck" is only proven on the device. If the iPhone check still shows a
  blurred top, the builder switches without a new spec: headers become
  `position: fixed; top: 0` (full width of their column), and the panes below get
  matching top padding (the header's measured height). Last resort: a solid `body`
  background in the header colour.
- **The new-agent screen gets a `.main-header`** (extends). Today `#/new` renders
  `AgentSettings` alone, so on a phone nothing is pinned at the top. It gets the same
  header as the other screens: back link plus "New agent".
- **No bottom inset floor** (reuses). Bottom padding keeps the bare
  `env(safe-area-inset-bottom)`. A floor is added only if the iPhone check shows content
  behind the home bar.

## Goals

- A solid, header-coloured top under the clock on every screen of the installed app.
- `theme-color` plumbing a light theme can use by only adding its palette.
- No content hidden under the header or behind the home bar.

## Non-goals

- The light theme itself (palette, toggle). `color-scheme` stays `dark`, and so does
  the manifest `theme_color`.
- Android/Chrome status-bar tweaks beyond `theme-color`.
- Header redesign beyond solid and pinned.
- Icons, service worker, push.

## Design

### `index.html`

- Viewport: `width=device-width, initial-scale=1.0` (no `viewport-fit=cover`).
- Keep `apple-mobile-web-app-capable=yes` and `mobile-web-app-capable=yes`; set
  `apple-mobile-web-app-status-bar-style` to `default`.
- The inline `<style>` holds the `:root` palette (`--bg`, `--panel`, `--panel-2`,
  `--border`, `--text`, `--muted`, `--accent`, `--accent-text`, `--danger`, `--user`)
  and `html { background: var(--bg) }`, replacing the hard-coded `#16181d`.
- The `<meta name="theme-color">` keeps a static `#16181d` as its initial content
  (fallback if the script fails), and right after the `<style>` an inline script runs:

```js
(() => {
  const meta = document.querySelector('meta[name="theme-color"]');
  const narrow = matchMedia('(max-width: 720px)');
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const update = () => {
    // Mirrors parseRoute in App.tsx: anything that isn't new or a/<id>… is home.
    const [p0, p1] = location.hash.replace(/^#\/?/, '').split('/');
    const home = !(p0 === 'new' || (p0 === 'a' && p1));
    const v = narrow.matches && home ? '--panel' : '--bg';
    meta.content = getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  };
  update();
  addEventListener('hashchange', update);
  narrow.addEventListener('change', update);
  dark.addEventListener('change', update);
})();
```

The `720px` breakpoint now lives in both this script and the mobile `@media` in
`styles.css`; a comment at each points to the other.

### `styles.css`

- Drop the `:root` palette (now in `index.html`), keeping font, `color-scheme` and the
  rest of `:root`.
- Remove `body { padding-top: env(safe-area-inset-top) }` and its comment. Nothing else
  uses the top inset.
- `.sidebar header`: `position: sticky; top: 0; z-index: 10; background: var(--panel)`.
  `.main-header`: the same with `background: var(--bg)`. Padding and height unchanged.
  No `backdrop-filter`, no alpha colours. There are no other sticky layers or popovers
  today, so `10` just leaves room both ways. The comment states the rule: above page
  sticky layers, below popovers.
- Bottom padding of `.composer`, `.enable-notifications` and `.tasks` is unchanged
  (`env(safe-area-inset-bottom)`).
- If the device check fails, apply the fallback in Key decisions.

### `App.tsx`

On `route.view === 'new'`, render a `.main-header` above `AgentSettings`: the back link
and `<h2>New agent</h2>`, no tab links. The form's own "New agent" `<h2>` becomes
redundant and is dropped for that case only. The edit form keeps its heading.

Loading, error and "Agent not found" screens have no header; their top is the `html`
background (`--bg`). On agent routes that matches the rule. On the home route at phone
width the rule gives `--panel`, so while loading (or on a load error) a `--panel`
status bar sits above a `--bg` screen. Accepted as cosmetic.

### Changelog

`docs/changelog/2026-12-22-ios-status-bar-header.md`: why both parts are needed (meta
tags alone still blurred on iOS 27, because iOS 26+ samples the pinned top element),
whether the sticky header or the fixed-header fallback was needed, and that it was verified on the owner's iPhone.
Cite `tailnet-https-dev-and-pwa`, whose edge-to-edge setup this reverses.

## Open questions

- **Q:** Should the header's bottom border stay? **Default:** yes. It's part of the
  header today, and iOS samples the colour from the header's body, not its edge.
- **Q:** On desktop, should `theme-color` follow the sidebar (`--panel`) instead?
  **Default:** no, `--bg`. The main pane is the larger area under the tab bar, and
  desktop tinting is cosmetic.

## Alternatives considered

- **Set `theme-color` from React on route change.** The brief's wording. Rejected for
  a second copy of the same rule: the inline script has to compute it before first
  paint anyway, and hash routing gives it every change.
- **Keep `viewport-fit=cover` and paint a solid block behind the inset.** That's the
  current setup plus a fill. iOS 26+ still blurs over edge-to-edge content, as the
  iOS 27 test showed.
- **Read the colour from the header element itself.** It's the most literal "header
  at the top", but no header exists before first paint, and it would need a
  MutationObserver on route changes.

- **Fixed header height with `scroll-padding-top`** (from the brief). Rejected: it would
  make the main header ~20px taller everywhere, and the document never scrolls, so the
  padding does nothing.
- **A 34px bottom floor in the installed app** (from the brief). Rejected for now: not
  observed on the device, it risks a double gap on iPhone, and the standalone query
  also hits Android, desktop and phones without a home bar.
- **A device spike before the build.** Rejected in favour of naming the fixed-header
  fallback, so a failed check doesn't need a new spec.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Single agent, Sonnet 5.5.** Three files (`index.html`, `styles.css`, `App.tsx`)
  plus the changelog, all one small, interdependent change with every decision
  settled here. It needs a browser check at phone and desktop widths, but no design
  judgement that calls for Opus.
