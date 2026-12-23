# Typing on a phone during browser takeover

While you have control of an agent's browser on a touch screen, a **Keyboard** button opens the phone's keyboard, and what you type goes to the browser as key presses. A row of special keys (Esc, Tab, arrows, Backspace, Enter) sits under it. noVNC opens no on-screen keyboard by itself, so you couldn't sign in from a phone before.

## Detail
- **A hidden textarea is the keyboard** (`frontend/src/MobileKeyboard.tsx`). Phone keyboards report text through `input` events, with autocorrect rewriting whole words, not through reliable key events. So the field's value is diffed: removed characters become Backspaces, added ones become keysyms.
  - **The sentinel:** the field always holds one space, so a Backspace on an "empty" field still shows up.
  - **Keysyms:** characters beyond Latin-1 are sent as `0x01000000 + code point`.
  - **Back to the sentinel** after a special key (an arrow or Tab moves the browser's caret, so the field's text no longer matches) and after a key that couldn't be sent (no connection, e.g. while reconnecting).
  - **No autocorrect** (`autocorrect="off"`): it would rewrite user names typed to sign in, and with it off Android keyboards suggest and learn less. Passwords are still typed into a plain text field, so a keyboard may learn them; a password mode is not built.
  - **Focus:** the special-key buttons keep the focus (and the keyboard) with `preventDefault` on pointerdown. The field is 16px, so iOS doesn't zoom.
  - **Tapping the page keeps the keyboard open:** noVNC focuses its canvas on every touch, which would close the phone's keyboard, so `focusOnClick` is off while it's open. Such a tap may move the browser's caret or focus to another field, so it also resets the field to the sentinel.
  - **Keyboard always opens** (blur, then focus, inside the tap), even when the app thinks it's open: Android's back key hides the keyboard without blurring the field. A **Done** key at the end of the special keys hides it.
- **No Enter while composing:** an Enter that confirms a word in an IME (`isComposing`) isn't sent as Return.
- **Keys go out only while noVNC is connected:** the client ref is set on `connect` and cleared on `disconnect`, since `sendKey` drops keys silently before then.
- **Touch screens only** (`pointer: coarse`): on a desktop, the real keyboard types straight into the picture, as before.
- **Key presses count as activity** for the 10-minute takeover timeout.
- **Verified live through the backend's VNC proxy** with a raw RFB client against a real form field: `H i x ⌫ space é 😀` arrived as "Hi é😀", so x11vnc accepts keysyms outside its keymap. With control returned, the same keys changed nothing (the view-only server).
- **Not verified:** a real phone keyboard (iOS and Android IMEs, autocorrect and composition in practice) and the button layout on a small screen.
