# Agent icon and colour

An agent can carry a chosen Lucide line icon and a tile colour, picked in Settings under Name
and drawn by the same `Monogram` tile in the agent list, header, view menu, Approvals and Usage.
An agent with nothing chosen keeps its letter on the colour hashed from its id, as before
(the tile from `night-butler-look`).

## Detail
- Stored as two nullable columns, `agents.icon` (a Lucide kebab-case name) and `agents.hue`
  (smallint 0–359), migration `0012_agent_look`; null is the letter and the automatic colour.
- The curated set (177 icons with hand-written search words) lives only in
  `frontend/src/agentIcons.ts`. The backend checks only the name's shape, so an icon later
  dropped from the set, or any unknown stored name, draws the letter instead of breaking.
- The server accepts any hue 0–359; the Settings box offers only the Automatic pill and 11
  swatches. A hue outside them shows as "Custom colour (hue N)".
- New dependency `lucide-react` (ISC licence), named imports only so Vite tree-shakes it: the
  main bundle grew by about 69 KB raw, 25 KB gzipped, more than the spec's ~15 KB estimate.
- A new agent has no id yet, so its preview tile and the Automatic dot are muted until it's created.
- Gaps: no agent marks in chat bubbles, push notifications or the app icon badge; the agent
  can't set its own look.
- Not verified with a real approval: none existed in the test copy, so the Approvals card was
  checked with a served response; the backend side is covered by `approvals.test.ts`.
