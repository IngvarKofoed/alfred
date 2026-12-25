# Icon picker grid collapses on iPhone

In agent Settings → Icon and colour, the icon grid on the installed iPhone app
draws all 177 icons stacked on top of each other in seven thin columns, so no
icon can be seen or tapped reliably. The grid sizes each button's height from
its width (`aspect-ratio: 1`) inside a scrolling box with automatic row
heights, and iPhone Safari resolves those rows to almost nothing. The fix gives
every cell a fixed 44×44 px size and fixed 44 px rows, so nothing about the
layout depends on Safari working out a height from a width. It's a CSS-only
change to the `.icon-grid` rules in `frontend/src/styles.css`.

## Outcome

**What you get:**

- On the iPhone app, the icon picker is a neat grid of evenly spaced square
  buttons, one icon per cell, that scrolls inside its box.
- Search results and the "No icon matches …" line sit in the same grid, laid
  out the same way.
- The picked icon's gold highlight surrounds just that one icon.

**How to verify:**

- On the installed iPhone app, open an agent's Settings: the icon box shows
  four rows of separate square icons, six or seven across depending on the
  phone's width, with a fifth row
  showing cut in half; scrolling inside the box reveals the rest without
  anything overlapping.
- Tap an icon: only that cell gets the highlight, and the tile at the top of
  the box changes to it.
- Type "mail" in the search: the matches line up from the top-left in the same
  square cells; type "zzz": one "No icon matches “zzz”." line shows inside the
  box.
- Open the same screen in desktop Chrome: the grid looks as above, with the
  columns spread evenly across the box's width.

## Key decisions

- **Fixed cell size instead of `aspect-ratio`** (diverges). Buttons get
  `width: 44px; height: 44px` and the grid `grid-auto-rows: 44px`, replacing
  `aspect-ratio: 1` on `.icon-grid button`. The square no longer depends on the
  browser deriving a row height from a column width, which is what iPhone
  Safari gets wrong. 44 px is Apple's minimum tap size; today's cells are about
  46 px, so they barely shrink.
- **Fixed columns, spread by `justify-content`** (extends).
  `grid-template-columns` goes from `repeat(auto-fill, minmax(46px, 1fr))` to
  `repeat(auto-fill, 44px)` with `justify-content: space-between`, so the cells
  stay square while the columns still fill the box's width at any screen size.
  `align-content: start` keeps a short search result at the top of the box.
- **Taller box so a half row shows** (extends). `max-height` goes from 212 px
  to 232 px, so the fifth row's icons show cut in half: a visible hint that
  the box scrolls, since iPhone hides the scrollbar until you scroll.
- **"No match" line in the 44 px row** (extends). `.icon-grid .none` keeps
  `grid-column: 1 / -1` and adds `align-self: center` with vertical padding
  dropped, so the one line sits centred in a single fixed-height row instead
  of overflowing it.
- **CSS only, no markup change** (reuses). The `AgentLook` markup in
  `frontend/src/AgentSettings.tsx` (one `<button>` per icon in
  `div.icon-grid`, `aria-pressed` for the selection) stays as it is; the
  highlight rule `[aria-pressed='true']` is unchanged and lands on the right
  cell once the cells stop overlapping.
- **Changelog entry cites `agent-icon-and-colour`** (reuses). A new
  `docs/changelog/2026-12-25-icon-picker-grid-on-iphone.md` records the cause
  and the fix and cites the entry that introduced the picker.

## Goals

- A usable, scrolling icon grid in the installed iPhone app.
- No visible change on desktop beyond cells 2 px smaller, columns spaced by
  the grid rather than stretched, and a box 20 px taller.

## Non-goals

- Changing the icon set, search words or colour swatches.
- Redesigning the Icon and colour box.
- Auditing other `aspect-ratio` uses in the app (there are none in grids today).

## Design

The rules today (`frontend/src/styles.css`, the `.icon-grid` block after
`.icon-search`):

```css
.icon-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(46px, 1fr)); gap: 4px; max-height: 212px; overflow-y: auto; … }
.icon-grid button { aspect-ratio: 1; min-height: 0; padding: 0; … }
```

Each row is `auto`, so its height has to come from the button's height, which
comes from its width through `aspect-ratio`, which comes from a flexible `1fr`
column. Inside a `max-height` scroll container, iPhone Safari settles those
rows at a near-zero height, so each column's 25 or so buttons paint over each
other — the thin stacked columns in the bug report. The selected button
still has its border, which is why one gold box floats over the pile.

After the change:

```css
.icon-grid { display: grid; grid-template-columns: repeat(auto-fill, 44px); grid-auto-rows: 44px;
  justify-content: space-between; align-content: start; gap: 4px;
  max-height: 232px; overflow-y: auto; /* padding, background, border as today */ }
.icon-grid button { width: 44px; height: 44px; min-height: 0; padding: 0; /* rest as today */ }
.icon-grid .none { grid-column: 1 / -1; align-self: center; padding: 0 0.4rem; /* colour, size, margin as today */ }
```

Everything else in the block — the 22 px icon size, the letter's font, hover
and pressed colours — is unchanged. `max-height` goes from 212 px to 232 px so
the box shows a half-cut fifth row as the hint that there's more to scroll.
With `box-sizing: border-box` the visible height is 232 − 2 border = 230 px:
6 px top padding plus four rows and their gaps (4 × 48 = 192) leaves 32 px of
the fifth row, which cuts its 22 px icons (11 px down in the cell) about in
half. At 212 px only about 1 px of those icons showed, and iPhone hides the
scrollbar until you scroll, so the box read as a complete grid of 28 icons. `min-height: 0` stays because the global `button` rule sets
`min-height: 40px`.

With `space-between`, the gap between columns grows to fill the width, and
because `auto-fill` makes every row the same tracks, the last partial row
lines up under the rows above it.

The mockup made for this card (`docs/mockups/icons-bug-bc7c19/`, not
committed) shows these rules at iPhone and desktop widths; the build can
copy the `.icon-grid` block from its `mockup.css`, except that it still has
`max-height: 212px`, which becomes 232 px here.

## Open questions

- **Q:** Should the fix be checked in iPhone Safari as a regular tab too, or
  only in the installed app? **Default:** the installed app is the check that
  counts; a Safari tab uses the same engine, so it's a cheap extra look, not a
  requirement.

## Alternatives considered

- **Keep `aspect-ratio`, add `grid-auto-rows: 1fr` or a padding-bottom hack.**
  Still asks Safari to derive height from a flexible width, the exact step
  that fails; fixed sizes remove the dependency.
- **Flexbox with wrapping instead of grid.** Would work, but the last row
  wouldn't line up with the ones above without spacer elements; grid with
  fixed tracks gets that for free.

- **Keep 212 px, or add a bottom fade or an "177 icons" count as the scroll
  cue.** Rejected for a taller box: the half-cut row is a hint without new
  elements, and 212 px showed no hint at all.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Single agent, Sonnet 5.5.** Three CSS rules in one file plus a changelog
  entry, fully pinned down here; nothing to interpret and nothing to hand off.
  The only real work is looking at it on the iPhone app and desktop Chrome.

## Amendments

- 2026-12-25: The iPhone check expects six or seven icons across, not about seven. A 390 px-wide iPhone fits six 44 px cells, so the old wording could fail a correct build.
