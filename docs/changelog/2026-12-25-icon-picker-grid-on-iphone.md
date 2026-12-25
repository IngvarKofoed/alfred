# Icon picker grid uses fixed 44 px cells

The icon grid now uses fixed 44 px cells and rows, so it no longer collapses into
stacked columns in the iPhone app.

## Detail
- Cause: rows were auto-sized through `aspect-ratio` from a `1fr` column inside a
  `max-height` scroll box, which iPhone Safari resolves to near-zero rows.
- The box grew from 212 to 232 px so a half-cut fifth row hints at scrolling, since iOS
  hides the scrollbar.
- Rejected: keeping `aspect-ratio` with `grid-auto-rows: 1fr` or a padding hack (both
  still derive height from a flexible width); flexbox (the last row wouldn't align
  without spacers); a fade or an icon-count cue instead of the cut row.
- Verification gap: checked in desktop Chrome and Chrome devtools iPhone emulation only,
  not yet on the installed iPhone app, which is the check that counts.
- The test in `iconGrid.test.ts` guards the CSS text, not the layout.
- Revisits the picker from `agent-icon-and-colour`.
