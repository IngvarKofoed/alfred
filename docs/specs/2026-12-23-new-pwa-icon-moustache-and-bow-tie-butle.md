# New PWA icon: moustache and bow tie butler

Replace the generic blue "A" app icon with an original flat mark: an ivory
handlebar moustache over a gold bow tie, with no face, on the app's existing
dark background (#16181d). It says what Alfred is, a discreet butler working
for you. It's inspired by Batman's Alfred but is not a copy of any DC artwork.
The same artwork, drawn once as SVG, is rendered to the existing PNG file
names, and a new white-on-transparent badge gives Android push notifications a
proper status-bar glyph. The look is the approved "Night" mockup in
`docs/mockups/new-wpa-icon-41d457/index.html` (artwork in `icon.js`).

## Outcome

**What you get:**

- The new moustache-and-bow-tie icon in the browser tab, on the home screen
  (Android and iOS), in the install prompt and as the image in push
  notifications.
- Push notifications on Android show a white moustache-and-bow-tie badge in
  the status bar and notification header instead of a generic square.
- Theme and background colours are unchanged (#16181d), so the app's header
  and splash screen look as before.

**How to verify:**

- Open the app in a desktop browser on a retina screen (after a hard
  reload): the tab shows the new icon, and the moustache and bow tie are both
  readable at the 32px tab size. On a non-retina screen the 16px tab shows
  only a light bar over a gold bar; that's expected.
- Install (or reinstall) the PWA on Android: the home-screen icon in the round
  mask shows the whole moustache and bow tie, nothing clipped. On iOS, "Add to
  Home Screen" shows the same mark with rounded corners.
- Trigger a push (e.g. a task that calls `notify_user`) on Android: the status
  bar and notification header show the white badge, and the notification's
  large icon is the new icon.
- Open `/badge.png` directly: a white silhouette on a transparent background,
  96×96.

## Key decisions

- **Artwork from the mockup, verbatim** (reuses). The paths, colours and
  1.06 scale come straight from the mockup's `icon.js` "Night" variant:
  moustache `#f3efe6`, bow wings `#c9a24a`, knot `#a8842f`, background
  `#16181d`, viewBox `0 0 512 512`. The person approved that exact drawing; the
  builder transcribes it, it doesn't redesign it.
- **One SVG for both `any` and `maskable`** (reuses). The manifest already
  uses `icon-512.png` for both purposes. The mockup keeps every shape inside
  the safe-zone circle (r=205 of 512, the central 80%), so one full-bleed
  square image serves both, and the manifest's `icons` list stays as it is.
- **PNGs rendered once and committed, no build step** (reuses). Like today's
  icons, `icon-192.png`, `icon-512.png`, `apple-touch-icon.png` (180×180) and
  the new `badge.png` are static files in `frontend/public/`, rendered from SVG
  with ImageMagick (`magick`, already on the host) and committed. The exact
  command goes in the changelog Detail so they can be re-rendered. No icon
  generator package is added.
- **Badge is a separate silhouette** (new). `badge.png` is the moustache and
  bow tie in pure white on transparent, from the mockup's `badgeSvg()`, padded
  into a square so it renders 96×96 without stretching. Android uses only its
  alpha channel, which is why it can't simply be the full icon.
- **Badge passed in the service worker** (extends). `sw.js` `showNotification`
  gets `badge: '/badge.png'` next to the existing `icon: '/icon-192.png'`.
  Every notification type uses the same badge; nothing in the backend's push
  payload changes.
- **Theme colour unchanged** (reuses). The chosen background is #16181d, the
  current one, so `manifest.webmanifest` `background_color` / `theme_color`
  and the `theme-color` meta tag in `index.html` (and its header-matching
  script) are left alone.

## Goals

- An icon that reads as "butler" and stays recognisable from 32px to 512px
  (retina tab, home screen, notification). At 16px, a non-retina tab, the
  padded mark shrinks to about 11×6 pixels and shows only a light-over-gold
  smudge; that's accepted.
- A real notification badge on Android.
- Same file names, so nothing that references the icons has to change.

## Non-goals

- Copying, tracing or echoing DC/Batman logos, artwork or an actor's likeness.
- Renaming or rebranding the app, or restyling the UI beyond the icon.
- Per-notification-type icons or images.
- A light-mode or monochrome (`purpose: "monochrome"`) manifest icon.

## Design

### Artwork

`frontend/public/icon.svg` becomes the mockup's `iconSvg('a')` output written
out as a static file: a full-bleed `#16181d` square, then a group scaled 1.06
around the centre holding the two mirrored moustache halves (ivory) and the
two mirrored bow-tie wings (gold) with a darker gold rounded-rect knot. The
mirrored halves can stay as `<path>` plus a `transform="translate(512 0)
scale(-1 1)"` copy, as in the mockup. Keep the file hand-readable: no editor
metadata, no embedded raster.

The safe-zone circle the mockup draws (`opts.safe`) is a preview aid only and
must not end up in the file.

### Rendered PNGs

From `icon.svg`, render:

| File | Size | Use |
|---|---|---|
| `icon-512.png` | 512×512 | manifest `any` + `maskable` |
| `icon-192.png` | 192×192 | manifest `any`, notification `icon` |
| `apple-touch-icon.png` | 180×180 | iOS home screen (iOS rounds the corners itself) |

All opaque, full-bleed, no rounded corners baked in. 8-bit RGBA is fine
(today's files are 16-bit, which only makes them larger).

### Badge

A temporary badge SVG from the mockup's `badgeSvg()`, with its viewBox
widened from `80 120 352 260` to a square centred on the same art (about
`80 86 352 352`; the art spans x 88–424 and y 170–354), all fills `#fff`, no background. Rendered to
`frontend/public/badge.png` at 96×96 with a transparent background. Only the
PNG is committed; the badge SVG isn't served, so it isn't kept as a file. In
the mockup the knot is the same white as the wings, so the bow tie reads as
one solid shape; that's intended for a silhouette.

### Service worker

In `frontend/public/sw.js`, the `push` handler's `showNotification` options
gain `badge: '/badge.png'`. Nothing else in `sw.js` changes. Browsers that
ignore `badge` (iOS, desktop) are unaffected.

### Caching

Browsers and installed PWAs cache icons aggressively. The nginx config and the
no-cache service worker are unchanged; an installed PWA may keep the old icon
until it's reinstalled (Android updates the manifest icon on its own
schedule). That's expected and noted in the changelog, not worked around with
renamed files, because the brief keeps the file names.

### Changelog

`docs/changelog/2026-12-23-moustache-bow-tie-icon.md`: lead says the app icon
is now the moustache-and-bow-tie mark and notifications have a badge. Detail
records the `magick` render commands, that the artwork's source is the mockup's
"Night" variant, the reinstall-to-refresh caveat, and that the Black tie and
Ivory colourways were considered and dropped.

## Open questions

- **Q:** Keep a re-render script (e.g. `scripts/render-icons.sh`) instead of
  putting the commands in the changelog? **Default:** no script; the icon
  changes rarely and the commands in the changelog are enough.
- **Q:** Should `badge.png` also be shipped at a larger size for high-density
  screens? **Default:** no; 96px is what Chrome on Android asks for and it
  scales it down itself.

## Alternatives considered

- **Black tie and Ivory colourways.** Shown in the mockup; the person chose
  Night. Ivory would also have meant changing the theme colour.
- **A separate maskable image with extra padding.** Unneeded: the artwork
  already fits the safe zone, and one image keeps the manifest unchanged.
- **A tighter favicon for 16px tabs** (a separate `favicon.svg`, or a
  tight-cropped `icon.svg` with a padded PNG source). Rejected: a readable
  16px tab isn't worth a second drawing; 32px and up is enough.
- **Generating PNGs at build time** (e.g. a Vite plugin or `sharp`). Adds a
  dependency and build step for files that change once in a long while.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Single agent, Sonnet 5.5.** One SVG transcribed from the mockup, four
  PNG renders, a one-line `sw.js` change and a changelog entry. No design
  interpretation left and nothing to hand off; the builder should look at the
  rendered PNGs (and the 32px size) before committing.
