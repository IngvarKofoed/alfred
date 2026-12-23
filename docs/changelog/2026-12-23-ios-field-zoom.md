# Touch-device fields are 16px, so iOS no longer zooms on focus

On touch devices every text input, select and textarea is 16px. iOS Safari and the
installed PWA no longer zoom in when a field is focused, and no longer stay zoomed
after a message is sent. Desktop is unchanged.

## Detail
- Rejected locking the viewport (`maximum-scale=1` / `user-scalable=no`): it blocks or
  weakens pinch-zoom, which is an accessibility loss.
- `!important` is on purpose and is the stylesheet's only one. More specific field rules
  (`.picker-compact select` at 0.85rem, `.memory-editor textarea` at 0.9rem) and any
  future field rule would otherwise bring the zoom back.
- Literal `16px`, not `1rem`: the root font is 15px.
- `pointer: coarse`, not the 720px breakpoint (a layout breakpoint catches narrow desktop
  windows and misses iPads), and not `any-pointer: coarse` (would change the desktop look
  on touchscreen laptops).
- Only `font-size` is set, never the `font` shorthand, so the memory editor keeps its
  monospace family.
- Known gaps: the check on a real iPhone is manual. Other keyboard and viewport issues
  (composer jumping when the keyboard opens, visual viewport height, landscape text
  inflation) are out of scope.
- Related: `2026-12-22-ios-status-bar-header`.
