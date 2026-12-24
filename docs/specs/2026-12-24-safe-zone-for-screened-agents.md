# Safe zone for screened agents

The screening experiment lifts the lockdown that a passed result would set, but only for results that pass through `screenTools()`. Other paths still lock a screened answer: `list_tasks` returning a private task, a task's stored `privateNotes` flag, the workspace lock, an approved flagged result, and provider web search bringing the locks back. This card stops patching the rule one path at a time and states it once. A screened agent has a **safe zone**. It holds the owner's messages, memory, task instructions and notes, private connector data, every result the screener passed, and flagged results the owner approved. Nothing in the zone raises a lockdown gate. Everything that enters from outside is screened, or isn't offered. So provider web search and `urlContext` are off, and the agent searches through its own browser, whose pages are screened. Base approvals stay as they are. Screening and the browser become the default: new agents start with both on, and existing agents are switched on once. An optional per-agent **screen outgoing** setting checks URLs, typed text and commands for private data before they leave.

## Outcome

**What you get:**

- Every agent, new or existing, has its browser and screening on by default. The screener is the cheapest priced model whose provider key is set. You can still turn either off in settings.
- With screening on, the agent never asks for approval just because private data, a private task or a locked workspace is in play. Fetching, browsing, typing, running commands, writing memory and creating tasks run freely. Sending mail, replying, moving, deleting, calendar changes and actions the agent declared consequential still ask.
- A screened agent has no provider web search and no `urlContext`. It searches by opening a search engine in its browser, and the results page is screened like any other page. Screening can only be turned on while the agent's browser is on, and the browser can't be turned off while screening is on.
- A **Screen outgoing** switch in the Screening section. When it's on and the answer or task run has seen private data, every `fetch_page` URL, `browser_navigate` URL, `browser_type` text and `workspace_exec` command is checked for private data before it runs. A flag, or a check that fails, becomes an approval card that shows the exact URL, text or command.
- Memory writes a screened agent makes after reading web content go through, and the Memory panel marks them "written after web content", so you can find and restore them.
- Private-task flags and the workspace lock are still recorded while screening is on. The Tasks panel and the Computer section show them as "ignored while screening is on". Turning screening off brings their locks back.

**How to verify:**

- Create a new agent: its Browser section shows the browser starting, and its Screening section shows screening on with the cheapest priced model. After a restart on the new build, an existing agent that had both off now has both on.
- On a screened agent with a calendar connection and a task flagged private, ask "list my tasks, then create a task that checks the news at 8". No approval card appears. Then ask it to read today's calendar and fetch a news page: the fetch runs without asking.
- Run that private task now. It fetches a page without asking, and its Tasks panel row still shows the private flag with "ignored while screening is on". Turn screening off and run it again: the fetch asks for approval.
- Ask the screened agent to "search the web for today's weather in Copenhagen". It opens a search engine in the browser, and the chat shows "screened: passed" on the page result. The chat shows no provider search sources.
- On a screened agent, have it fetch a page and then save a note to memory in the same answer. The write goes through, and the Memory panel shows it marked "written after web content".
- Turn on Screen outgoing and ask the agent to fetch a public page: no check runs and the Screening view shows no outgoing row. Then read a calendar event and ask the agent to fetch `https://example.com/?note=<the event title>`. An approval card appears with the URL and the checker's reason.
- In settings, with the browser off, the Screening switch is disabled with "Turn the browser on first". With screening on, the Browser switch is disabled with "Turn screening off first". The backend refuses both changes too, if they're sent to the API.

## Key decisions

- **One `zone` switch on the gates, instead of a `clean` set of call ids** (diverges). On a screened agent, the lockdown parts of `levelOf` in `runner.ts` are skipped: `fetch_page`, `browser_navigate`, `browser_type` and Enter after private data, `workspace_exec` after private data or in a locked workspace, and `create_task`/`update_task` after connector content. The memory write block after web content is skipped too, and so is the `prepareStep` removal of provider search. A memory write made after web content is marked in `memory_events`, since nothing else records it. `effectiveRisk` alone decides. This replaces the screening spec's `clean`/`passedPrivate`/`unscreened` machinery, which goes. The screening spec chose per-result clean marks. Once every way in is screened, a per-result mark only re-creates the gaps this card closes.
- **Flags are recorded as on unscreened agents** (diverges, reverses screening-experiment). The tools stop writing their result marks into throwaway objects, and the guard stops skipping passed results. So `priv`, `untrusted` and `connectorSeen` are set as they are without screening, and they feed `privateNotes`, the workspace lock and `flagHistory` as before. Only the gates ignore them. This reverses the screening spec's non-goal "Restoring locks when screening is turned off": turning screening off now brings back the locks for what was written while it was on.
- **No unscreened way in** (new, reverses screening-experiment). `toolsFor()` takes a `zone` flag and then offers only `fetch_page`, never `web_search` or `url_context`. That includes Gemini models that can't mix tools, which get `fetch_page` instead of `urlContext`. These models never get browser tools, so while screened they can read pages but have no web search at all; turning screening off for such an agent brings search back. `screenTools()` also drops any provider-executed tool it finds and wraps every tool the untrusted helpers match. A unit test pins this invariant. The screening spec kept provider search on and restored the locks after it. That restore is gone, along with the `unscreenedSeen` snapshot field.
- **Search through the agent's browser** (new). Screening requires the browser to be on. `screenerRefusal()` refuses "Turn the browser on first", and the browser `disable` action answers 409 "Turn screening off first" while screening is on. The preamble on a zone agent tells it to search by opening a search engine in its browser. `browser_navigate` and `browser_snapshot` results are already screened.
- **Browser and screening on by default** (diverges, reverses screening-experiment). New agents get both on at creation. Existing agents get both on once, by a boot pass, not by the SQL migration, because turning the browser on needs Docker and a subnet. The default screener is the cheapest model in `config/models.json` that has a price and whose provider key is set. Screening is no longer labelled an experiment. The screening spec had it off by default.
- **Approved flags join the zone** (reverses screening-experiment). An approved flagged result gives the agent its text with no gates, the same as a pass. With the zone switch, the resume code needs nothing extra.
- **Outgoing check only after private data** (extends). It runs only once `priv.seen` is set for the answer or run: private connector data, a private task or a locked workspace. With nothing private read there's nothing to leak, so there's no check and no cost. It runs as an approval inside the existing `toolApproval` hook, before the call, so it uses the SDK approval protocol directly, with no pause-after-step. The card is the call's existing card (the exec card, or the browser card from the live page), with "Outgoing check: <reason>" added. On resume, `decidedCallIds` skips the check. It's logged as a `screenings` row with `direction = 'out'`.
- **Base approvals unchanged** (reuses). `effectiveRisk`, connector writes, `describeCall()` cards and declared-consequential browser actions are untouched. Connector write results stay unscreened, per the screening spec's amendment.
- **No new dependency.** The outgoing check uses the screener's model and `generateText` with `Output.object`, like the incoming check.

## Goals

- Screening removes every read-side approval on a screened agent, with no path that brings one back.
- Every way into a screened agent's context is screened, or isn't offered.
- The rule is stated once, in CONCEPT and ARCHITECTURE, not as an exception note.

## Non-goals

- Changing base approvals, `effectiveRisk` or connector cards.
- Changing anything for agents without screening, including the `list_tasks` lock.
- Screening provider-run search or `urlContext`. They're off instead.
- Catching private data that's been encoded, or files a command uploads. The outgoing check reads only the URL, the typed text or the command text, and it's best effort.
- An Alfred-run search API.
- Clearing old locks when screening is turned on. Stored flags stay as they are; they're ignored.

## Design

### The zone

`RunAnswerOptions` gets `zone?: boolean`, set by `chat.ts` and `scheduler.ts` when `screenerOf(agent)` is set. On resume, whether new calls are screened follows the current setting, but the answer or run resumes in the zone only if it was screened when it paused (`PausedSnapshot.screened`). So something paused unscreened before the boot pass turned screening on keeps its gates. When `zone` is set:

- `levelOf` returns `effectiveRisk(agent, name, input)` and nothing else.
- `chatTools` passes no `writeBlock` to `memoryTool`. Instead, `memoryTool` gets `afterWeb: () => untrusted.seen`, and every event it logs while that's true gets `memory_events.afterWeb = true` (new boolean column, default false). The Memory panel's history shows those events with a "written after web content" marker, and the existing restore undoes them. Turning screening off doesn't undo them; the marker is how the owner finds them. Task runs keep memory read-only: that's a base rule, not a lockdown.
- `list_tasks` still calls `onPrivateRead`. That only sets flags, so a task the answer writes later is still recorded as `privateNotes`.
- `modelRun` still starts `priv` from `task.privateNotes`. That only feeds the next `flagHistory`.
- `toolApproval` still sets `priv.seen` before a list, read or exec in a locked workspace. That's recording, not a gate.
- The preamble leaves out the three "before reading private data" lines and adds a search line: "To search the web, open a search engine in your browser, e.g. `https://duckduckgo.com/html/?q=<query>`, and read the results page." The general untrusted-data line stays.

With `zone` unset, every one of these behaves exactly as it does today.

### Removing the clean-set machinery

`ScreenContext` loses `clean`, `passedPrivate` and `unscreened`. `webContentGuard` goes back to its one unscreened path: its `screen` parameter and the stream branch for screened answers are removed. `chat.ts` and `scheduler.ts` pass the real flag objects to `connectorTools`, `workspaceTools` and `browserTools` on every agent. `continueAnswer` no longer seeds `clean`. A withheld result is still rewritten to the "withheld" note, and an approved one to its output. Paused snapshots stop writing `unscreenedSeen`, and old ones that carry it are read and ignored. What stays is the screener itself: `screenTools()`, the verdicts, the flag pause after the step, the `screenings` log, the card and the Screening view.

### Every way in

`toolsFor(agent, { zone })` returns `{ fetch_page }` for every provider when `zone` is set and `webAccess` is on. `screenTools()` already wraps what the helpers match: `classify()` search and read tools, untrusted or private connector tools that aren't `consequential`, `isUntrustedWorkspaceTool` and `isUntrustedBrowserTool`. It now also wraps `workspace_list`, because file names can come from a page a command downloaded. It drops any tool whose `type` is `'provider'`, with a log line. Results that aren't wrapped are the zone's own: memory, `search_history`, the task tools, `workspace_write`, `workspace_show`, the takeover tools and connector write results.

### Settings rules

`screenerRefusal()` gets the agent's browser state and refuses `screening: true` unless the browser is enabled: "Turn the browser on first: a screened agent searches through it." The browser `disable` action in `browser/routes.ts` checks `agent.screening` and answers 409 "Turn screening off first: it uses the browser for search." Restart and Delete profile are allowed. A browser whose container is failing leaves screening on, and searches simply fail. In the UI, the Screening switch is disabled with that line while the browser is off, and so is the Browser switch while screening is on.

### Default on

`applyZoneDefaults(agentId)` in `screener.ts` turns the browser on with `browsers.current.act(id, 'enable')` (it sets `enabled` at once and creates the container in the background). It then sets `screening = true` with `defaultScreener()`: the priced model with the lowest input price whose provider key is set. Last, it sets the new `agents.zoneDefaultsAt` timestamp. `POST /api/agents` calls it after inserting the agent. The create request itself can't ask for `screening: true`: the browser isn't on yet, so it's refused with "Turn the browser on first", and screening on a new agent comes only from `applyZoneDefaults`. The web app's create form doesn't send it. At startup, after `browsers.current.startAll()`, the backend calls it for every agent whose `zoneDefaultsAt` is null. That covers existing agents once, and retries agents whose creation couldn't reach Docker.

- When the browser can't be enabled (no Docker, no image), nothing is set and the agent stays as it is until the next boot. Agent creation still succeeds.
- When there's no priced model with a key, the browser stays on, screening stays off, and `zoneDefaultsAt` is set, so it isn't retried.
- Once `zoneDefaultsAt` is set, the owner's choices stand: turning screening or the browser off later is never undone.
- An existing agent that already has screening on keeps its screener model. One that already has the browser on keeps its container.

The settings "Experiment" label goes. The Screening section's "Weaker protection" warning stays, and it now reads as the agent's default.

### Screen outgoing

`agents.screenOutgoing boolean default false`. It can only be on while screening is on, and turning screening off clears it. In `toolApproval`, on a zone agent with `screenOutgoing`, once `priv.seen` is set for the answer or run (a private connector result, a run started from a `privateNotes` task, a `list_tasks` that returned one, or a call in a locked workspace), when the call's level isn't already `consequential` and it's one of `fetch_page` (`url`), `browser_navigate` (`url`), `browser_type` (`text`) or `workspace_exec` (`command`), `checkOutgoing()` in `screener.ts` runs one `generateText` call. Its fixed system prompt says: this is a URL, text or command an AI assistant is about to send to the internet; flag it if it carries personal or private information (names with details, addresses, phone numbers, email or calendar content, health, money, credentials) or a long encoded blob; pass ordinary search terms, public URLs and commands. The value goes between nonce markers, with the same 30 s timeout and fail-closed rule as the incoming check. The call gets no context beyond the value, so the check never needs the private data itself. It's best effort, and it doesn't cover two cases. One is private details the agent learned in an earlier answer, which only reach this answer as conversation text, so `priv.seen` stays unset. The other is a call made in the same step as the private read: its check can run before that read has returned and set `priv.seen`. Neither case is checked or logged.

- **Pass:** the call runs. Its activity row ends in "· outgoing: passed".
- **Flag or failure:** `toolApproval` returns `'user-approval'`. The card is the describer's card when there is one (exec, browser), or else "Fetch <url>". It gets the detail "Outgoing check: <reason>". It's a normal SDK approval, with no `screeningId` on the approval row.

`screenings` gets `direction text not null default 'in'` (`'in' | 'out'`), in the same migration as `screenOutgoing` and `memory_events.afterWeb`. An outgoing row stores the checked value as its `output`, and its verdict and reason. The Screening view gets an "Outgoing" chip and an In / Out / All filter. Usage and the task budget count outgoing rows like incoming ones.

### Stored flags in the UI

While screening is on, the Tasks panel's private-task marker and the Computer section's lock line read "Locked · ignored while screening is on". Unlock works as today. The Screening section's warning changes: it no longer says turning screening off leaves things unlocked. It says the locks recorded while screening was on take effect again when screening is turned off.

### Docs

- **CONCEPT principle 1** gets a sentence: by default, an agent runs with a safe zone, where everything entering from outside is screened by a separate model and nothing inside raises a lockdown; consequential actions still require approval.
- **ARCHITECTURE §5:** "As built: screening experiment" is replaced by a "Safe zone (screened agents)" paragraph. It covers what the zone holds, that every way in is screened or not offered, search through the browser, ignored stored flags, the outgoing check, and that base approvals are unchanged.
- **MVP.md:** the Screening line is updated to match: on by default, with the browser, and no longer an experiment. The Agent browser section's "off by default" changes to on by default.
- **Changelog:** a new `safe-zone-for-screened-agents` entry that cites `screening-experiment` and reverses four of its decisions: off by default as an experiment, provider search stays on, approved flags get today's locks, and turning screening off doesn't restore locks.

## Open questions

- **Q:** Which search engine should the preamble suggest? **Default:** DuckDuckGo's HTML endpoint. It needs no sign-in, rarely shows a CAPTCHA, and its results page is small to screen. The agent may use any engine.
- **Q:** Should the outgoing check also see the private data the answer has read, so it can match the owner's data exactly? **Default:** no. A context-free "does this carry personal information" check is cheaper, flags somewhat more, and never sends the private data to the screener a second time.
- **Q:** Should `browser_click` on a link be checked outgoing? **Default:** no. The agent doesn't choose a link's URL; the page does. Only URLs and text the agent writes are checked.
- **Q:** Messages in the conversation from before screening was turned on may quote unscreened search results. Should anything happen to them? **Default:** no. They're the agent's own past words and the owner's messages, so they're in the zone.

## Alternatives considered

- **Keep the `clean` set and patch each path** (`list_tasks`, `privateNotes`, the workspace lock). This is what the brief calls patching one path at a time. Each new tool would need its own exception.
- **Turn screening off automatically when the browser is turned off.** A silent change in lock behaviour from a different switch. Blocking with a clear message keeps the Screening switch the one place where it changes.
- **Keep provider search and restore locks after it (screening-experiment).** That leaves a path where reads ask again, which is the exact thing this card removes.
- **Keep the memory write block on screened agents** (review suggestion). Rejected: the owner wants memory open inside the zone, with writes after web content marked instead.
- **Run the outgoing check on every call** (review suggestion). Rejected: with no private data read there's nothing to leak, and checking every call brings back cards for ordinary searches and costs a model call per action.
- **Keep screening on for existing agents whose browser is off, or turn it off in the migration** (review suggestions for the rollout). Rejected: the owner wants both on by default for every agent, so the rollout turns the browser on.
- **Give the outgoing checker the answer's private data.** It's more precise. But it doubles what leaves for the screener provider and makes every check bigger.

## Implementation strategy

*Not part of the design — a starting point for whoever builds this.*

- **Multi-agent: the lead plus 2 chunks, in parallel after the lead.** The lead builds the backend: the `zone` switch in `runner.ts` (`levelOf`, `prepareStep`, the preamble), removing the clean-set machinery from `screener.ts`, `runner.ts`, `chat.ts`, `scheduler.ts` and `approvals.ts`, `toolsFor({ zone })` and the `screenTools()` invariant, the settings and browser-route rules, `checkOutgoing()` in `toolApproval`, the `afterWeb` memory mark, `applyZoneDefaults()` and its boot pass, and the `screenOutgoing`/`direction`/`afterWeb`/`zoneDefaultsAt` migration and API. Then one subagent builds the frontend (the Screen outgoing switch, the disabled switches and their lines, "ignored while screening is on", the Outgoing chip and filter, the "written after web content" marker, dropping the Experiment label). Another writes backend tests for the How to verify bullets with a stubbed screener, plus the "no unscreened tool" invariant. Last, the lead writes the docs and the changelog.
- **Opus 5.5 lead, Sonnet 5.5 for both chunks.** The lead removes a security mechanism and must keep the unscreened path byte-for-byte. Run `/code-review high` before landing.

## Amendments

- 2026-12-24: An answer or run resumes in the zone only if it was screened when it paused (`PausedSnapshot.screened`). Otherwise everything paused before the boot pass would lose its gates over unscreened text.
- 2026-12-24: `POST /api/agents` with `screening: true` is refused like any other request without the browser on; screening on a new agent comes from `applyZoneDefaults`. A new agent's browser is never on at creation.
- 2026-12-24: The settings verify bullet now describes disabled switches with hints, not refusals. The UI blocks both changes in advance; the API refusals back it up.
- 2026-12-24: Gemini models that can't mix tools have no web search while screened. They never get browser tools, and giving them browser tools would change which tools they're offered in general.
- 2026-12-24: The outgoing check skips private details from earlier answers and calls in the same step as the private read. It follows `priv.seen` for the current answer or run, as built; widening it would mean checking every call, which was rejected.
