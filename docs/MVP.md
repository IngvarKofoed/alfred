# Alfred — MVP

The smallest version of Alfred worth running: **multiple agents, each with its own configuration and one ongoing conversation, and a free choice of LLM provider, model and reasoning level.** It is for testing only.

The MVP is a strict subset of [ARCHITECTURE.md](ARCHITECTURE.md). Everything it builds stays in the long-term design. Everything it leaves out can be added later without rework.

## In scope

### Agents

- Create, edit and delete agents.
- Each agent has its own configuration:

| Field | Description |
|---|---|
| `name` | Display name |
| `instructions` | Personality and standing instructions; becomes the system prompt |
| `provider` | LLM provider, e.g. `anthropic`, `openai`, `google` |
| `model` | Model id from the provider's model list |
| `level` | Reasoning level: `off`, `low`, `medium`, `high` |

### Conversation

- Each agent has **one ongoing conversation**. There is no "new conversation".
- Answers stream into the UI.
- All messages are stored in Postgres.
- Each assistant message records the `provider`, `model` and `level` that produced it, plus its token usage.
- Provider, model and level can be changed at any time. The change applies from the next message on.
- **The full history is sent to the model on every turn.** There is no compaction or truncation. A long conversation will get slower and more expensive, and will eventually hit the model's context limit. This is accepted for the MVP. A context-limit error is shown in the UI rather than handled.

### Providers, models and levels

- Built on the Vercel AI SDK, with one provider package each for Anthropic, OpenAI and Google.
- API keys come from environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`). A provider is offered in the UI only if its key is set.
- Models are listed in a config file per provider, with a display name and whether the model supports reasoning. Adding a model is a config change, not a code change.
- `level` is mapped to each provider's own option in one place in the backend:

| Level | Anthropic | OpenAI | Google |
|---|---|---|---|
| `off` | no extended thinking | lowest effort the model allows | no thinking budget |
| `low` / `medium` / `high` | thinking / effort setting | `reasoningEffort` | `thinkingConfig` |

  The exact option names and values are taken from the AI SDK version in use when this is built. For models that don't support reasoning, the level selector is disabled.

### Web app

Three screens, responsive for desktop and mobile:

1. **Agent list:** all agents, with a button to create one.
2. **Agent settings:** name, instructions, provider, model and level.
3. **Chat:** the agent's conversation, with a compact provider/model/level picker.

### Running it

- Docker Compose with three services: backend, frontend and Postgres. `restart: unless-stopped`.
- Reached through Tailscale (`tailscale serve`). No login: only devices on the user's tailnet can reach it.

## Stack

| Component | Technology |
|---|---|
| Backend | Node.js / TypeScript / Fastify |
| LLM | Vercel AI SDK (Anthropic, OpenAI, Google providers) |
| Database | PostgreSQL via Drizzle |
| Streaming | SSE |
| Frontend | React / TypeScript / Vite |
| Infrastructure | Docker Compose, Tailscale |

## Out of scope

Execution containers, the browser and takeover, tools and MCP, Redis/BullMQ, durable runs, memory, context compaction, scheduled tasks, notifications, approvals, budgets and cost limits, authentication.

## Likely next step

Scheduled tasks and push notifications: an agent that does something on its own and posts the result into its conversation. That is where Redis/BullMQ comes in.
