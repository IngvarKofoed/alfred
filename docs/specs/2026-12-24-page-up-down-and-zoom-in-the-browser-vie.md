# Page up/down and zoom in the browser view on a phone

On a phone, the Browser view (`#/a/<id>/browser`) shrinks the agent's 1280×800 screen to the phone's width, so text is too small to read. It also gives no easy way to scroll the agent's page: a one-finger drag is a mouse drag, and the key row has no Page Up or Page Down. This spec adds **PgUp** and **PgDn** to the mobile keyboard's special-key row and to the browser bar while you have control. It also adds **zoom and pan of the picture** in the web app, by pinch or by buttons. Zooming works whether you are watching or have control, and never reaches Chromium. To make sure a gesture can't click or type by accident, the web app on a touch screen takes over touch input to the picture itself. A tap becomes a click (only with control), and every drag or pinch moves the picture, not the page. Desktop is unchanged.

## Outcome

**What you get:**

- On a phone with control, **PgUp** and **PgDn** in the browser bar scroll the agent's page in one tap, with no need to open the keyboard. They are in the keyboard's key row too.
- On a phone, you can pinch or use **−** / **+** to zoom the picture of the agent's browser, drag to move around while zoomed, and press **Fit** to go back. This works while watching and while in control, in portrait and landscape.
- With control, a tap still clicks where you tapped, at any zoom. Dragging and pinching only move the picture.
- On a desktop, the Browser view looks and behaves exactly as before.

**How to verify:**

- On a real phone, take control and tap PgDn and then PgUp in the browser bar on a long page, without opening the keyboard: the page scrolls down and back up. The same keys in the open keyboard's row do the same.
- Pinch out on the picture while watching, drag around, then tap Fit: text becomes readable and the picture moves with your finger. Fit brings back the whole screen. Do the same in landscape.
- Keep the same Browser view open on a desktop while you pinch and drag on the phone: the desktop picture doesn't change, so Chromium's own zoom and scroll stay as they were.
- With control and zoomed in, tap a link: it opens. The next tap, on Return Control, works the first time. Then drag and pinch across a page with links and form fields: nothing gets clicked, selected or typed.

## Key decisions

- **Zoom by resizing noVNC's target, not a CSS transform** (extends). noVNC already sizes the picture to its container (`scaleViewport`, which reruns on a `ResizeObserver`). So zooming means making the target element `.browser-canvas` k times the fitted size, inside `.browser-screen`, which clips and is panned by setting its scroll position. noVNC maps pointer positions from the canvas's real size, so clicks still land in the right place at any zoom. With a CSS `transform: scale()`, every click would land k times off. noVNC's own `clipViewport` + `dragViewport` gives only one fixed zoom (1:1), so it is not used.
- **The web app owns touch on the picture** (new). On touch screens (`pointer: coarse`, the same test `MobileKeyboard` uses), a capture-phase listener on `.browser-canvas` stops every touch event before noVNC's gesture handler sees it. It then reads the gesture itself. noVNC's gesture handler can't be paused partway through a gesture: a second finger landing after the first leaves it with a stray tap, drag or long-press. So noVNC never gets touch at all.
- **Taps reach the page as synthetic mouse events** (new). A tap with control is replayed as `mousemove` and `mousedown` on noVNC's canvas and `mouseup` on `window`, all at the tap point, through noVNC's normal mouse path. The `mouseup` goes to `window` because noVNC's `mousedown` sets a full-page mouse capture overlay that only a `mouseup` reaching `window` releases. noVNC has no public pointer API, and this avoids calling its private methods. noVNC's `viewOnly` still drops these events while you are only watching, which keeps the lease rule enforced where it was.
- **Drag and pinch move the picture, with or without control** (diverges). Before this change, with control, a one-finger drag was a mouse drag, a long press was a right click, a two-finger drag scrolled the page and a pinch sent Ctrl+wheel, which zoomed Chromium itself. All of these are gone on touch screens. This is the only way to meet "zooming doesn't change the page" and "no accidental clicks". PgUp, PgDn and the arrow keys take over scrolling.
- **PgUp/PgDn in the key row and in the browser bar** (extends). They are two more entries in `SPECIAL` in `frontend/src/MobileKeyboard.tsx` (keysyms `0xff55` and `0xff56`). On touch screens with control, the same two keys also sit in the browser bar, so scrolling takes one tap and the phone's keyboard doesn't cover the page you're reading. Both places send them the same way as Esc and the arrows: through `sendKey`, only with control, and they count as activity.
- **Zoom is local view state** (new). It lives in the `BrowserView` component: not stored, not sent to the backend, the same in both lease states. It survives the noVNC reconnect that a lease change causes, because the target element and its size outlive the `RFB` instance. No backend or lease changes.
- **No new dependency** (reuses). The gesture code is a few dozen lines on plain touch events. A gesture library would bring its own ideas about click synthesis, which is exactly what has to be controlled here.

## Goals

- Readable text in the Browser view on a phone, in both orientations, whether watching or with control.
- A one-tap way to scroll the agent's page while in control, without opening the phone's keyboard.
- No gesture that is meant to zoom or pan can click, select, type, scroll or zoom anything in Chromium.

## Non-goals

- Scrolling or sending keys while only watching. The lease rules don't change.
- Zooming the page inside Chromium (Ctrl +/−), or changing its 1280×800 screen size.
- Any change on desktop, including touch laptops that report `pointer: fine`.
- Mouse drags (text selection, sliders, drag and drop) and right clicks from a phone. See Open questions.

## Design

### PgUp and PgDn

`KEYS` gains `Page_Up: 0xff55` and `Page_Down: 0xff56`. `SPECIAL` becomes Esc, Tab, PgUp, PgDn, ←, ↑, ↓, →, ⌫, Enter, then Done. The row already wraps (`.mobile-keys`). Each key resets the hidden field to the sentinel, like the other special keys. Chromium decides what the key does: on a page it scrolls about one screen; inside a text field it moves the caret, as on a real keyboard. The row is still shown only while the keyboard is open, which means only with control.

On touch screens with control, the browser bar also shows **PgUp** and **PgDn** buttons, before the zoom group. They call the same `send` that `BrowserView` hands to `MobileKeyboard`, and the `KEYS` constants are shared. Keys scroll only what has focus in Chromium: after a tap into a scrollable pane, they scroll that pane, and inside a text field they move the caret. They don't scroll sideways. These limits are accepted. They are hidden while watching, because the lease rules don't change.

### Zoom state and layout

`BrowserView` holds `zoom` (1 = fit) and passes it to `Screen` along with a setter. `Screen` turns it into a size:

- **Fit size.** The fitted canvas size is `fit = min(W/1280, H/800)` times 1280×800, where W×H is `.browser-screen`'s client size. The 1280×800 comes from noVNC's framebuffer size once connected, not a constant.
- **Zoomed size.** `.browser-canvas` is made `zoom × fit size`. It is centered in `.browser-screen` while smaller than it on an axis, and placed from the pan offset otherwise. noVNC's `ResizeObserver` rescales the canvas by itself. `scaleViewport` stays on and `clipViewport` stays off.
- **Panning.** `.browser-screen` has `overflow: hidden`, and the pan offset is its `scrollLeft`/`scrollTop`, set from code. It is clamped so the picture never moves past its edges.
- **Limits.** Zoom runs from 1 to the level where one agent pixel is 2 CSS pixels: `max = 2 / fit`, which is about 6.5 in portrait on a 390-px-wide phone. The `+` and `−` buttons zoom by ×1.5 about the centre of the view.
- **Resize and rotation.** When `.browser-screen` resizes (rotation, the keyboard opening), the zoom factor is kept, the point at the centre of the view stays at the centre, and the result is clamped again.

Desktop (`touch` false) never shows the controls, and zoom stays 1. So `.browser-canvas` keeps today's `position: absolute; inset: 0`, and nothing changes there.

### Touch handling

On touch screens only, `Screen` adds capture-phase, non-passive listeners on `.browser-canvas` for `touchstart`, `touchmove`, `touchend` and `touchcancel`. Each calls `stopPropagation()` and `preventDefault()`. This stops noVNC's gesture handler, the phone's own page zoom and scroll, and the compatibility mouse events. The gesture is worked out in a small module of pure functions, `frontend/src/pictureGestures.ts`, so it can be unit tested without a DOM:

- **Tap.** One finger, released within 10 CSS px of where it landed and within 500 ms, with no second finger at any point. With control, the tap is replayed at the touch's `clientX`/`clientY`: `mousemove` and then `mousedown` (`buttons: 1`) on noVNC's `<canvas>`, then `mouseup` (`buttons: 0`) on `window`. In noVNC 1.7.0, `mousedown` calls `setCapture(canvas)`, which shows a fixed, full-page capture overlay (`#noVNC_mouse_capture_elem`, z-index 10000). Only a `mouseup` that reaches `window` or the overlay releases it, and noVNC's `stopPropagation()` keeps a `mouseup` sent to the canvas from getting there. A canvas `mouseup` would leave the overlay up, swallowing the next tap anywhere in the app and sending a stray release to the page. Sent on `window`, noVNC's capture proxy forwards it to the canvas with the same coordinates and releases the capture. While watching, nothing happens.
- **Pan.** One finger moving past the 10 px threshold. The scroll offset follows the finger. Once a gesture has moved, it can't become a tap.
- **Pinch.** Two fingers. Zoom changes by the ratio of finger spacing, about their midpoint, which also pans. A gesture that has ever had two fingers never becomes a tap, even if one finger lifts first.
- **Three or more fingers.** Ignored.

Activity reporting is unchanged in shape: the existing capture listener on `INPUT_EVENTS` still sees `touchstart`, so pans and pinches with control keep the 10-minute takeover alive, and so do replayed clicks. `MobileKeyboard`'s "tap elsewhere resets the field" listener uses `pointerdown` on the document, which touch handling doesn't stop, so it still works. Keeping focus on the hidden field while it's open (`focusOnClick` off) still applies to replayed `mousedown`s.

### Controls

On touch screens, the browser bar gets, after the lease button, PgUp and PgDn (only with control, see above), then a zoom group: **−**, **+** and, when zoom > 1, **Fit**. They are plain `<button>`s with `aria-label`s ("Zoom out", "Zoom in", "Fit to screen"). − is disabled at fit and + at the maximum. The group is shown in both lease states, and the bar already wraps.

### Docs

`docs/MVP.md`'s Takeover bullet gains PgUp/PgDn in its key list and one sentence on zoom: "On a touch screen you can zoom and move the picture (pinch or −/+, Fit to go back); a tap is a click only while you have control, and drags and pinches never reach the page." It also gets a changelog entry, `docs/changelog/2026-12-24-browser-view-zoom-and-page-keys.md`, which cites `mobile-takeover-keyboard`. `ARCHITECTURE.md` describes nothing at this level, so it is left alone.

## Open questions

- **Q:** Should a long press then drag do a mouse drag (for text selection or sliders) with control? **Default:** not built. Without it, the phone can't do mouse drags or right clicks; a desktop can. It can be added to `pictureGestures.ts` later without changing anything else.
- **Q:** Should double-tap toggle between fit and a readable zoom? **Default:** no. With control, a double tap has to stay a double click on the page, and the gesture should mean the same in both lease states.
- **Q:** Should zoom be remembered per agent across visits? **Default:** no. It starts at Fit each time the view opens, so you always see the whole screen first.

## Alternatives considered

- **noVNC's `clipViewport` + `dragViewport` at 1:1.** No custom gestures, but only one zoom level. Its pinch still sends Ctrl+wheel to Chromium with control, and its one-finger drag still turns into a long-press right click. Rejected.
- **CSS `transform: scale()` on the picture.** Smooth, but noVNC turns pointer positions into screen positions using the untransformed scale, so every click would land off by the zoom factor. It would mean patching noVNC's coordinate code. Rejected.
- **Pass one finger to noVNC and take only two-finger gestures.** This would keep mouse drags, but by the time the second finger lands, noVNC has already started tracking the first. It then fires a stray tap, drag or long press. Rejected because it breaks the "no accidental click" goal.
- **Two-finger drag as page scroll with control** (replayed as `wheel` events, with only a pinch zooming). This would keep scrolling the pane under your fingers, but it needs a rule to tell a pinch from a two-finger drag, and it lets a gesture reach the page. Rejected in favour of PgUp/PgDn in the bar.
- **PgUp/PgDn only in the key row.** Scrolling would need the keyboard open, which covers half the screen. Rejected for buttons in the bar.
- **A "Move picture" mode toggle with control.** Safe, but it adds a mode to remember, and the default mode would still forward pinch as Chromium zoom. Rejected for always owning touch.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Single agent, Opus 5.5.** Three frontend files on one code path (`BrowserView.tsx`, `MobileKeyboard.tsx`, a new `pictureGestures.ts` with its unit test) plus `styles.css` and the docs. The zoom layout and the touch handling depend on each other at every step, so there is no chunk to hand off. The hard part is the real-phone check in both orientations, which is done by hand.
