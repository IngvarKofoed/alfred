# Agent memory, history search and compaction

Each agent now keeps a long-term memory in markdown files: `/memories/MEMORY.md` is in every prompt, and topic files are read on demand. The agent edits them with one `memory` tool, and you edit them in a Memory panel with a change log and restore. `search_history` finds anything in the conversation. Before the history passes 100k tokens (or 70% of the context window), Alfred runs a memory flush and then summarizes older turns. The model sees the summary, while the chat and the database keep everything. Spec: `docs/specs/2026-12-22-memory-and-compaction.md`.

## Detail
- Changes ARCHITECTURE.md §6. Memory was planned as rows with title and tags behind a title index; it is now `MEMORY.md` plus topic files. Run summaries, nightly consolidation and truncating tool results to artifacts aren't built.
- The tool has the command shape of Anthropic's memory tool, but it is a plain function tool on every provider. The native `memory_20250818` would add Anthropic's "view memory first" guidance and likely an extra step on every Claude answer.
- Compaction is Alfred's own, not provider-native (Anthropic `compact_20260112`, OpenAI `contextManagement`). Native summaries are provider-specific, and OpenAI's are encrypted, which would break switching an agent's provider.
- Compaction trigger: `TRIGGER_CAP` 100,000 tokens or 70% of `contextWindow`, whichever is lower. Every current model has a window of about 1M, and 70% alone meant $1–3 per message. Kept word for word: the last 20,000 tokens or 20% of the window, whichever is lower, and at least the last 4 messages; Summarize now keeps exactly 4. A history too big for the model is summarized oldest-first in chunks, so compaction always fits.
- Prompt-injection guards:
  - once an answer has seen web content, the `memory` tool refuses writes until the user confirms in a later message (`webContentGuard` middleware in `runner.ts`)
  - task runs only get `view`
  - `search_history` is chat only, so task runs still never see the conversation
  - the flush can write, but its note is shown next to the divider
- History search is Postgres full-text with the `simple` configuration: any word, prefix matching, plus `around` to read the messages next to a hit. No stemming, so Danish inflections only match by prefix. Embeddings are deferred (§6 phase 2).
- Context windows in `config/models.json` are from the providers' model pages on 2026-12-22. Gemini 2.5 Flash has none listed and falls back to 128,000.
- Verified live on a scratch database with Gemini 4 Hydrogen:
  - memory writes from chat, the change log, Summarize now, and answering from memory after compaction
  - with a 6,000-token window: automatic compaction, chunking, search over compacted messages, Stop during compaction, and the write block after `fetch_page`
- Not verified: the Memory panel and dividers in a browser, Anthropic and OpenAI, Postgres (PGlite only), and a task run reading memory against a real model.
- Review changes:
  - The size estimate uses the last answer's **first**-step input plus its stored text. The last step's input included that answer's own web results, which are never resent, so the next message compacted for nothing.
  - The flush runs up to 90% of the window, not 70%, so small-window models don't skip it exactly when compaction starts.
  - The flush note now reflects the memory changes the flush actually made, not only its reply.
  - A failed or stopped compaction's cost is added to the answer. A failed "Summarize now" still records no cost.
  - A compaction that throws no longer loses the answer.
