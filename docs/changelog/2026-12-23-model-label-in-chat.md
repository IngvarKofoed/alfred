# Model shown, not picked, in chat; composer clear of iPhone corners

The chat no longer has a provider/model/level picker row: provider, model and level are
changed only in agent Settings. The chat header shows the active model and level as a small
line under the agent's name ("GPT-6 Luna · Low"), which links to Settings. In the installed
iOS app the composer has a bottom floor, so it sits above the home indicator.

## Detail
- The label uses the same level fallback answers do: a stored level the model doesn't list,
  or an unconfigured model, shows "Default". An unconfigured model shows its raw id, as the
  answer footer does. Only the chat header has the label; Tasks, Memory and Settings don't.
- `ModelPicker` lost its `compact` prop, and `.picker-compact` / `.chat-toolbar` are gone, so
  the `.picker-compact select` note in `ios-field-zoom` no longer applies. Settings is the
  picker's only caller. The `mvp-chat-with-model-choice` picker-in-chat decision is reversed.
- Composer floor: under `@supports (-webkit-touch-callout: none)` and
  `@media (display-mode: standalone) and (pointer: coarse)`, bottom padding is
  `0.75rem + max(env(safe-area-inset-bottom), 34px)`. This is the home-bar floor that
  `ios-status-bar-header` named as the fallback, since without `viewport-fit=cover` iOS
  reports a 0 inset. Android and browser tabs are unchanged.
- Unverified assumption: that the installed app draws to the bottom screen edge while
  reporting a 0 inset. If iOS instead keeps the page inside the safe area, the composer sits
  about 80px above the edge. With the keyboard open the home indicator is hidden, so the
  floor may show as a gap above the keyboard. Home-button iPhones and iPads also get 34px,
  more than they need; CSS can't tell them apart. Not yet checked on a real iPhone.
