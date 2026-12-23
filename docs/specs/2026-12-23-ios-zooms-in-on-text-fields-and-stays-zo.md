# Text fields at 16px on touch devices, so iOS stops zooming

On iPhone, focusing the chat composer zooms the page in, and it stays zoomed
after sending until you pinch back out. iOS Safari (and the installed PWA, which
uses the same engine) zooms in on any focused text field whose computed font size
is under 16px. Alfred's base font is 15px (`frontend/src/styles.css:4`), fields
inherit it through `font: inherit`, and a few are smaller still. The fix is one
CSS rule: on touch devices, every text input, textarea and select is 16px. Nothing
changes on desktop, and the viewport tag is left alone so pinch-zoom keeps working.

## Outcome

**What you get:**

- On iPhone, in Safari and the installed app, tapping the chat composer, typing
  and sending leaves the page at normal scale.
- The same holds for every other field: agent settings, the compact
  provider/model/level picker, the memory editor, the approval reason box,
  connector settings, tool risk selects.
- Pinch-to-zoom still works everywhere.
- Desktop (mouse or trackpad) looks exactly as it does today.

**How to verify:**

- On iPhone, open an agent's chat, tap the composer, type, send: the page never
  zooms, and the layout stays at full width.
- Tap the compact model picker, open the Memory panel and edit a file, and type a
  rejection reason on an approval card: none of them zoom.
- Pinch out on the chat: it still zooms, and pinches back.
- On a desktop browser, field text is the same size as before (15px, or the smaller
  sizes in the picker and memory editor).

## Key decisions

- **Make fields big enough, don't lock zoom** (reuses). The fix is font size, not
  `maximum-scale=1` or `user-scalable=no` in the viewport tag
  (`frontend/index.html:5`). Locking zoom is an accessibility loss and the brief
  rules it out. The viewport tag stays as it is.
- **Scoped to `(pointer: coarse)`** (new). The rule sits in an
  `@media (pointer: coarse)` block, so phones and tablets get 16px fields and mouse
  and trackpad devices are untouched. This is the first pointer media query in the
  app; the existing `max-width: 720px` breakpoint is about layout and would wrongly
  include a narrow desktop window and miss an iPad.
- **One override at the end of `styles.css`, with `!important`** (diverges). The
  stylesheet has no `!important` today. Here it is deliberate: the smaller fields
  are set by more specific selectors (`.picker-compact select` at 0.85rem,
  `.memory-editor textarea` at 0.9rem), and any field rule added later would
  silently bring the zoom back. One forced rule covers today's fields and future
  ones without listing selectors. A comment above it says why.
- **16px, not `1rem`** (new). The root font is 15px, so `1rem` is 15px and would
  still zoom. The rule uses `16px` literally.
- **Fields only** (reuses). Buttons, labels, message text and the rest keep the
  15px base. Buttons don't trigger the zoom, and the brief keeps the app's font
  size unchanged outside fields.

## Goals

- No focus zoom on any text field in Alfred on iOS, in Safari or the PWA.
- Keep pinch-to-zoom and the desktop look unchanged.

## Non-goals

- Locking zoom through the viewport tag.
- Raising the app's font size outside fields, or on desktop.
- Mobile layout or typography redesign.
- Other keyboard and viewport problems (the composer jumping when the keyboard
  opens, `100%` height vs. the visual viewport, landscape text inflation).

## Design

Append to the end of `frontend/src/styles.css`:

```css
/* iOS zooms in on any focused field under 16px, and the root font is 15px.
   On touch devices, fields are 16px. !important so more specific field rules
   (.picker-compact select, .memory-editor textarea, ...) can't undercut it. */
@media (pointer: coarse) {
  input, select, textarea { font-size: 16px !important; }
}
```

`font-size` alone is set, so the `font: inherit` family stays: the memory editor
keeps its monospace font, only its size changes. Line height stays `1.5`, so the
composer grows by about a pixel per line, which is fine given its
`field-sizing: content` and `max-height: 40vh`.

Fields this covers today (16 in `frontend/src`): the chat composer (`Chat.tsx`),
agent settings fields and the full picker (`AgentSettings.tsx`, `ModelPicker.tsx`),
the compact picker selects (0.85rem), the memory editor textarea (0.9rem), the
approval reason input (`.approval-actions input`), tool risk selects (`.tool
select`), task and connector fields (`connectors/IcloudCalendar.tsx`). Checkboxes
match the selector too; font size has no visible effect on them, and their size is
set by `width`/`height`.

Why this also fixes "stays zoomed after sending": iOS only zooms because of the
font size, and doesn't zoom back out on blur. With no zoom on focus there's
nothing to stay zoomed.

The compact picker's selects get a little taller on phones (16px text inside
`0.3rem 0.5rem` padding). That's the cost of not zooming, and it's within the
header row's room.

Changelog: `docs/changelog/2026-12-23-ios-field-zoom.md`, noting the rejected
viewport lock and the `!important` reason under Detail.

## Open questions

- **Q:** Should a touchscreen laptop or an iPad with a trackpad, where the primary
  pointer may report `fine`, be covered too (`any-pointer: coarse`)?
  **Default:** no, `pointer: coarse`. iPadOS Safari requests desktop sites and
  doesn't do the focus zoom in practice, and touchscreen laptops don't zoom on
  focus at all; `any-pointer` would change the desktop look on those machines.

## Alternatives considered

- **`maximum-scale=1` in the viewport tag.** Stops the zoom in one line, but in
  Safari it also blocks or weakens pinch-zoom depending on version, and the brief
  rules it out.
- **Raise the root font to 16px on touch.** Fixes fields as a side effect but
  enlarges the whole app on phones; out of scope per the brief.
- **Fix each small selector individually, no `!important`.** Works today, but the
  next field rule with a smaller size quietly reintroduces the bug.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Single agent, Sonnet 5.5.** One CSS rule and one changelog entry; the design
  is fully settled and needs no interpretation. The real check is on an iPhone.
