# Alfred — Concept

## What Alfred is

Alfred is a self-hosted, always-on platform for autonomous personal AI agents. Each agent is an independent digital assistant with its own:

- personality and instructions
- persistent memory
- one ongoing conversation
- scheduled tasks
- tools and permissions
- dedicated Linux execution environment with a persistent browser

Agents work **reactively**, responding to user instructions, and **proactively**, running scheduled tasks, monitoring information and notifying the user when something relevant happens.

## Core capabilities

### One conversation per agent

Each agent has a single, ongoing conversation with the user, like a relationship rather than a set of sessions. Messages the agent starts on its own (scheduled task results, alerts, questions) are posted into the same thread. Continuity over time comes from memory and context compaction, not from separate threads. Separate topics get separate agents.

### Persistent browser

Each agent has its own persistent browser. It can interact with websites and authenticated services without dedicated API integrations. Tabs, cookies and sessions survive restarts.

### Connectors

Agents reach outside services through **connectors**. A connector links one agent to one account, for example a calendar or a mailbox, and gives that agent tools for it. You connect an account in the agent's settings; the agent never sees the password. What a connector lets an agent change goes through approval, and data read through a connector can't be sent onward without your say. The browser is for everything without a connector.

### Human browser takeover

Through the web interface, the user can watch an agent's browser live and temporarily **take control**: log in to a website, solve a CAPTCHA or do a manual step. They then **return control**. The browser session continues uninterrupted, and the agent resumes with the same tabs and sessions.

### Web interface

A responsive web app (desktop and mobile) for:

- chatting with agents
- configuring their behaviour, instructions and permissions
- inspecting and editing memory
- managing scheduled tasks
- reviewing activity history and cost
- answering approval requests
- live browser viewing and takeover

### Notifications

Agents can reach the user when the web app is not open, through push notifications to an installed PWA. Approval requests, task results and alerts all arrive this way.

### Independence from user devices

The platform runs as background services on a dedicated Ubuntu host. It does not depend on the user's devices, active SSH sessions or a desktop login session, and it starts automatically after a reboot.

## Guiding principles

1. **Untrusted content is the main threat.** Agents read web pages, emails and documents that may contain instructions aimed at the agent (prompt injection). Consequential actions require explicit user approval. Network access is restricted. Content from tools is treated as data, not instructions. By default, an agent runs with a safe zone: everything entering from outside is screened by a separate model, and nothing inside the zone raises a lockdown; consequential actions still require approval.
2. **Intelligence outside, execution inside.** Agent loops, LLM credentials and memory live in the central backend. Execution containers are disposable workers with no access to secrets or to other agents.
3. **Durable by default.** Every agent run can survive a crash or reboot and resume where it left off.
4. **Bounded autonomy.** Every agent has explicit limits on spending, steps and permissions. Proactive behaviour must never run away silently.
5. **Observable.** Everything an agent does (model calls, tool calls, browser actions, costs) is recorded and inspectable.

## Non-goals (for now)

- Multiple conversations per agent.
- Multi-user or multi-tenant operation. Alfred serves a single owner.
- Public internet exposure. Access is through Tailscale only.
- Dynamic provisioning or suspension of containers. Containers stay running by default; this is a later optimization.

See [ARCHITECTURE.md](ARCHITECTURE.md) for how this is built.
