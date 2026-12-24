# Choose an icon and colour for each agent

Today every agent's mark is a coloured first letter (`Monogram`), its colour hashed from the agent's
id (`monogramHue`). Agents that share a first letter look alike, and the owner can't make a mark
say what the agent is for. This adds an "Icon and colour" box to the agent's Settings: a searchable
grid of flat Lucide line icons (or the letter) and a row of colour swatches (or the automatic
colour). The choice is stored as two nullable columns on `agents` and drawn by the same
`Monogram` tile everywhere it shows now. An agent with nothing chosen looks exactly as it does today.

## Outcome

**What you get:**

- In an agent's Settings, under Name, an "Icon and colour" box: a large preview tile, a search box
  over a grid of line icons with the letter as the first choice, and an "Automatic" pill followed
  by 11 colour swatches.
- After Save, the agent's tile shows the chosen icon and colour in the agent list, the agent header
  and its view menu, Approvals and Usage.
- Agents where nothing was chosen keep their letter and hashed colour.

**How to verify:**

- Open an agent's Settings, search "mail", pick the envelope, pick the Teal swatch, Save: the tile
  in the sidebar, the header, the phone's view menu, the agent's row in Usage and its cards in
  Approvals all show a dark envelope stroke on a teal tile.
- Search "zzz": the grid says no icon matches. Clear the search: the letter is back as the first choice.
- Press "Use letter and automatic colour", Save: the tile is the letter on the same colour it had
  before this feature, everywhere.
- An agent created before this change, never edited, looks identical to before.
- Open the browser's network panel: no icon is fetched from outside the app.

## Key decisions

- **Lucide via `lucide-react`, a curated set** (new). Add `lucide-react` (ISC licence) and import
  roughly 150 chosen icons by name in one module, `frontend/src/agentIcons.ts`. Named imports are
  tree-shaken by Vite, so the bundle grows by those icons only (about 50 KB raw, ~15 KB gzipped),
  not the ~1,600-icon library. No runtime fetch, no CDN.
- **Icon stored by Lucide name, not as SVG** (new). `agents.icon` holds a kebab-case name such as
  `mail`. The frontend's curated map turns it into a component; a name the map doesn't know (an
  icon later dropped from the set) draws the letter. The backend only checks the name's shape, so
  the icon list lives in one place.
- **Colour stored as a hue** (extends). `agents.hue` is a smallint 0–359, null meaning "automatic".
  The tile keeps today's `hsl(var(--h) 45% 68%)`, so picked and automatic colours have the same
  softness and the swatches are just hues. `monogramHue(id)` stays the fallback, unchanged.
- **One tile component** (extends). `Monogram` takes the agent's optional `icon` and `hue` and
  draws an icon or the letter on the chosen or hashed colour. All four call sites keep calling it;
  no new avatar component.
- **Approvals carry the look** (extends). `ApprovalJson` gains `agentIcon` and `agentHue` next to
  `agentName`, selected in the same join, because the Approvals page has no agent object.
- **Saved with the Settings form** (reuses). The two fields ride the existing `PATCH /api/agents/:id`
  and `POST /api/agents` through `agentInput`/`agentPatch`; nothing is saved until Save, like Name.

## Goals

- Let the owner tell agents apart at a glance and pick a mark that says what each one is for.
- Keep today's look for agents nobody customises.
- Stay inside the night butler look: single-colour strokes, the tile's existing softness.

## Non-goals

- Emoji, illustrated avatars or uploaded images.
- The app's own home-screen icon (the moustache and bow tie).
- Icons or colours the agent sets itself (no tool for it).
- Agent marks in chat message bubbles, push notifications or the app icon badge.
- A free colour picker: the 11 swatches are the only custom colours.

## Design

### Storage and API

Migration `0012_agent_look.sql` adds two nullable columns to `agents`: `icon text` and
`hue smallint`. Existing rows get null for both, which is today's look. Drizzle schema in
`backend/src/db/schema.ts` gets `icon` and `hue` with a comment pointing at this spec.

`agentInput` in `backend/src/server.ts` gains
`icon: z.string().regex(/^[a-z0-9-]{1,64}$/).nullable().default(null)` and
`hue: z.number().int().min(0).max(359).nullable().default(null)`; `agentPatch` repeats them
without defaults, so a PATCH that leaves them out keeps them. `null` means "letter" or
"automatic". The hue isn't limited to the 11 swatches on the server: the swatch list is a UI
choice, and any hue renders correctly. `GET /api/agents` and `GET /api/agents/:id` return the
columns as part of the row already. `listApprovals` in `backend/src/approvals.ts` selects
`agents.icon` and `agents.hue` beside `agents.name`, and `approvalJson` takes them as
`agentIcon`/`agentHue` (the decision response in `server.ts` passes the agent's values too).
The Usage page has no agent object either: `usageReport` in `backend/src/usage.ts` also selects
`agents.icon` and `agents.hue` in its agents query, and `UsageAgent` (backend) and
`UsageResponse.agents` (`frontend/src/api.ts`) gain `icon` and `hue`.

### The tile

`Monogram` (`frontend/src/Monogram.tsx`) takes
`agent: { id: string; name: string; icon?: string | null; hue?: number | null }`. It sets
`--h` to `agent.hue ?? monogramHue(agent.id)`. When `agentIcon(agent.icon)` finds a component, it
draws that Lucide icon (`strokeWidth={2}`, `aria-hidden`) inside the span instead of the letter. A
new rule `.mono svg { width: 58%; height: 58% }` sizes it, and the icon takes the tile's existing
text colour (`color: var(--bg)`), so it reads as a dark stroke on the soft tile, the same ink as
the letter. A `lg` size (64px, radius 18px) is added for the Settings preview. `Approvals.tsx`
passes `{ id: a.agentId, name: a.agentName, icon: a.agentIcon, hue: a.agentHue }`. `Usage.tsx`
passes its usage-report row, which now carries `icon` and `hue`. The agent list and the header
pass the full agent, whose `Agent` type in `api.ts` gains `icon` and `hue`.

### The curated set

`frontend/src/agentIcons.ts` exports one array of `[name, Component, keywords]`, roughly 150
entries chosen for what personal agents do: mail and messages, calendar and time, money and
shopping, food, travel and places, home, health and fitness, work and documents, research and
books, code and computers, news and weather, people and family, plus a few neutral marks (star,
sparkles, compass, bell). Keywords are short English words written by hand (envelope's are
"mail email inbox letter"), so a search for "food" finds the fork and knife. `agentIcon(name)`
returns the component or undefined. Search matches the query, trimmed and lower-cased, against the
name and keywords by substring.

### The Settings box

In `frontend/src/AgentSettings.tsx`, a fieldset "Icon and colour" sits directly under Name, for
both editing and a new agent. Its parts, from the mockup:

- **Top row:** the `lg` tile showing the unsaved choice live (the letter follows the Name field as
  you type), a line "Icon: mail" or "Letter: M" with "Teal background" or "Automatic colour"
  under it, and, when either is set, a button "Use letter and automatic colour" that clears both.
- **Icon:** a search input with a magnifier, placeholder "Search icons, e.g. mail, food, money",
  over a scrolling grid (about four rows high, 46px cells) on the page background. The first cell
  is the letter, shown only while the search is empty. The selected cell has the brass accent
  border and tint; others are muted and brighten on hover. With no matches the grid says
  "No icon matches “…”."
- **Colour:** an "Automatic" pill whose dot shows the agent's hashed colour, then 11 round 30px
  swatches: Red 8, Orange 28, Amber 46, Olive 95, Green 145, Teal 178, Sky 205, Blue 228,
  Violet 262, Plum 300, Pink 335. The selected one gets a cream outline ring. Each swatch has its
  colour name as its accessible label.

Every grid cell and swatch is a `button type="button"` with `aria-pressed`, so the choice is
announced and the form doesn't submit. The choice joins the form state and is sent on Save with
the rest; Cancel discards it. After Save, the agent list and header refresh the way they already
do after a rename.

For a new agent there's no id yet, so the Automatic pill's dot and the preview tile use a neutral
muted colour until the agent is created; after that the hashed colour applies.

## Open questions

- **Q:** Should the picker show on the New agent form, or only once the agent exists?
  **Default:** on both; the automatic colour just can't be previewed before the agent has an id.
- **Q:** Stroke width 2 in the tile vs 1.8 on the tab icons? **Default:** 2, as in the mockup: the
  tile icon is drawn smaller (about 20–22px), and 1.8 looks thin there on the soft background.
- **Q:** Should the curated set be about 150 icons? **Default:** yes; it can grow later by adding
  lines to `agentIcons.ts`, with no data change.

## Alternatives considered

- **The whole Lucide library, lazy-loaded only in Settings.** Every icon available, the main
  bundle untouched, but the tiles elsewhere would still need each chosen icon, which means either
  a second loading path or the full set. Rejected for a curated, searchable list.
- **Store the SVG markup on the agent.** No frontend lookup, but it puts markup in the database and
  in API responses, and it renders whatever is stored. Rejected.
- **Copy icon paths by hand into `icons.tsx`**, as the app's tab icons are. No dependency, but 150
  hand-copied icons drift from upstream and lose the licence trail. Rejected.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Multi-agent: the lead plus 1 chunk, Opus 5.5 lead, Sonnet 5.5 chunk.** The lead does the
  backend (migration `0012`, schema, `agentInput`/`agentPatch`, `approvalJson`, `usageReport` in `usage.ts`), the `Monogram`
  change, `api.ts` types and the Settings box. In parallel, one subagent writes
  `frontend/src/agentIcons.ts`: picks the ~150 icons by the categories above, writes keywords, and
  exports `agentIcon(name)` and the search function, with a unit test that every name resolves.
- Build and run the migration in this worktree's own dev backend, never against the owner's running one.
- Changelog entry `docs/changelog/<date>-agent-icon-and-colour.md`.
