# Remove the model picker from chat; keep the composer clear of iPhone corners

The chat screen loses its provider/model/level picker row, the `.chat-toolbar` under the
header. On a phone it takes a whole row in every conversation, and the model rarely
changes. Provider, model and level are changed only in agent Settings, which already has
the full `ModelPicker`. In place of the picker, the chat header shows the active model and
level as a small read-only line under the agent's name, e.g. "GPT-6 Luna · Low". It is a
link to Settings. Separately, in the installed iPhone app the composer gets a bottom floor,
so the message box and Send button sit above the home indicator and clear of the rounded
screen corners.

## Outcome

**What you get:**

- A chat screen with no picker row. The messages start right under the header, on every
  screen size.
- A small "GPT-6 Luna · Low" line under the agent's name in the chat header, which opens
  the agent's Settings.
- In the installed app on an iPhone, the message box and Send button sit fully inside
  the screen's rounded corners, above the home indicator.

**How to verify:**

- Open any agent's chat on desktop and on a phone: there is no provider/model/level
  dropdown, and the header shows the model and level under the agent's name. Tapping that
  line opens Settings.
- Change the model in Settings and save, then go back to chat: the header line shows the
  new model, and the next answer's footer names it.
- On an iPhone, open the installed app's chat: the edges of the message box and the Send
  button aren't clipped by the corners, and there's a gap between them and the home
  indicator.
- On desktop, the chat, Tasks, Memory and Settings screens look as before, apart from the
  picker row being gone and the label being added.

## Key decisions

- **Label is a second line under the agent name** (extends). The `<h2>` in the agent
  `.main-header` in `App.tsx` gets a small muted link under the name, styled like the
  sidebar's `.sidebar h1 .version`. It is not a separate row or a separate header item: on
  a phone the header already holds back, name, Tasks, Memory and Settings, and there's no
  room beside them. The header grows by one line of small text (about 13px), far less than
  the picker row it replaces.
- **Label only on the chat view** (new). Tasks, Memory and Settings headers stay as they
  are. Settings already shows the full picker, and the brief asks for the label in chat.
- **Label text reuses the answer footer's formatting** (reuses). `modelName(providers,
  provider, model)` from `api.ts` and `levelLabel(level)` from `ModelPicker.tsx`, joined
  with " · ", exactly as `AssistantMessage` builds its footer. An unconfigured model shows
  its raw id, as the footer already does.
- **Picker code in chat is deleted, not hidden** (breaking, internal only). `Chat.tsx`
  loses the toolbar, `changeModel`, `pickerError` and the `onAgentChange` prop, and
  `ChatLoader` and its call in `App.tsx` lose it too. `ModelPicker` loses its `compact`
  prop, and `styles.css` loses `.picker-compact` and `.chat-toolbar`. Settings stays the
  only caller.
- **Composer bottom floor in the installed iOS app** (diverges). The page doesn't use
  `viewport-fit=cover` (see changelog `ios-status-bar-header`), so iOS reports
  `env(safe-area-inset-bottom)` as 0, and the installed app runs to the bottom screen edge.
  The composer's `calc(0.75rem + env(safe-area-inset-bottom))` therefore adds nothing.
  Under `@supports (-webkit-touch-callout: none)` (iOS/iPadOS WebKit only) and
  `@media (display-mode: standalone) and (pointer: coarse)`, the composer's bottom
  padding becomes `calc(0.75rem + max(env(safe-area-inset-bottom), 34px))`, where 34px is
  the home-indicator inset on Face ID iPhones. Android keeps its current padding. This is the "bottom floor for the home bar"
  fallback that `ios-status-bar-header` named for when content is seen behind it.

## Goals

- Free the row the picker took on every chat screen.
- Keep the active model visible in chat, with one tap to change it.
- Keep the composer clear of the iPhone's rounded corners and home indicator in the
  installed app.

## Non-goals

- Changing how provider, model or level work, or what Settings offers.
- Other iOS keyboard and viewport issues, such as the composer jumping when the keyboard
  opens.
- Turning on `viewport-fit=cover` or reworking the safe-area handling elsewhere (the Tasks
  panel and the sidebar's notification button keep their current padding).
- A broader chat layout redesign.

## Design

### Header label

In `App.tsx`, the agent header renders, for `route.view === 'chat'` only:

```tsx
<h2>
  {current.name}
  {route.view === 'chat' && (
    <a className="model-label" href={`#/a/${current.id}/settings`}>
      {[modelName(providers, current.provider, current.model), levelLabel(effectiveLevel)]
        .filter(Boolean).join(' · ')}
    </a>
  )}
</h2>
```

`.model-label` is `display: block`, muted, about 0.75rem, weight 400, line-height 1.2, with
the same ellipsis truncation as the `<h2>`, so a long model name can't push the nav links
off a phone screen. Its `title` and `aria-label` read "Model: GPT-6 Luna, Low. Change in
Settings". `current` is the agent from `App`'s list, which `upsert` updates when Settings
saves, so the label follows a change without a reload. A change still applies from the next
message, because the backend reads the agent's stored provider, model and level when an
answer starts. That doesn't change.

`effectiveLevel` uses the same fallback the removed picker used: look up the model's
`levels` in `providers`, and use `default` when the stored level isn't among them (or the
model isn't configured). Otherwise, after a change to `config/models.json` or the SDK
catalog, the header could say "High" while answers run on Default. MVP.md already says a
stored level the model doesn't support falls back to `default`. If the level is `default`,
the label shows "Default", as the answer footer does.

### Removing the picker from chat

`Chat.tsx` drops the `.chat-toolbar` div, the `ModelPicker` and `Selection` imports (it
keeps `levelLabel`), `changeModel`, `pickerError` and the `onAgentChange` prop. The
`.messages` list then sits directly under the header. Each answer's footer is unchanged: it
still names the model and level that produced it, from the message's own metadata.

### Composer floor

In `styles.css`, after the `.composer` rule:

```css
@supports (-webkit-touch-callout: none) {
  @media (display-mode: standalone) and (pointer: coarse) {
    .composer { padding-bottom: calc(0.75rem + max(env(safe-area-inset-bottom), 34px)); }
  }
}
```

`-webkit-touch-callout` is supported only by iOS/iPadOS WebKit, so Android and other
installed touch apps keep their current padding. iPhones with a home button and iPads
(whose home-indicator inset is about 20px) also get the 34px, slightly more than they need,
because CSS can't tell them from Face ID iPhones; that's accepted.

The floor rests on an assumption not yet checked on a device: that without
`viewport-fit=cover` the installed app draws to the bottom screen edge while reporting a 0
inset, as the screenshot of the clipped composer suggests. If iOS instead keeps the page
inside the safe area, the composer would sit about 80px above the edge. With the keyboard
open the home indicator is hidden, so the floor may show as a gap above the keyboard. Both
risks are accepted: the iPhone check in the Outcome catches them, and the rule is one block
to remove.

`max()` keeps it correct if `viewport-fit=cover` is ever turned back on and iOS reports the
real inset. With 34px plus 0.75rem below it, the composer's bottom edge sits about 46px above
the screen edge. At that height the iPhone's corner curve is under a pixel from the side, so
the 1rem side padding is enough and no horizontal inset is needed. Desktop and Safari in a
browser tab don't match `display-mode: standalone`, so they're unchanged.

### Docs

- `docs/MVP.md`, Web app, item 3 becomes: "**Chat:** the agent's conversation, with the
  active model and level shown in the header; they're changed in Settings."
- A changelog entry `docs/changelog/2026-12-23-model-label-in-chat.md` records the removal
  and the composer floor, and cites `ios-status-bar-header`, `ios-field-zoom` (whose
  `.picker-compact select` note no longer applies) and `mvp-chat-with-model-choice`.

## Open questions

- **Q:** Should the label hide the level when it is `default`, showing just "GPT-6 Luna"?
  **Default:** no. Show "Default", matching the answer footer.

## Alternatives considered

- **Turn `viewport-fit=cover` back on** to get the real inset from iOS. Rejected for now:
  `ios-status-bar-header` removed it deliberately while fixing the blurred status bar, and
  bringing it back reopens that, plus top-inset handling on every screen.
- **Label as a chip beside the nav links.** Rejected: on a 390px phone the header row is
  already full, and the label would squeeze the agent name to a few letters.
- **Floor on every installed touch device, Android included.** Rejected in review: Android
  has no home indicator, and `@supports (-webkit-touch-callout: none)` limits it to iOS.
- **Check on the iPhone first, split the floor into its own card, or drop it while
  typing.** Raised in review; the owner chose to keep the floor as written and rely on the
  post-build iPhone check.
- **Keep the picker on desktop only.** Rejected in Refine: one behaviour on every screen
  size is simpler, and the model rarely changes.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Single agent, Sonnet 5.5.** Four source files (`App.tsx`, `Chat.tsx`, `ModelPicker.tsx`,
  `styles.css`) plus `MVP.md` and one changelog entry. All on one screen, the decisions are
  settled, and no chunk stands apart, so neither a second agent nor Opus would earn its cost.
