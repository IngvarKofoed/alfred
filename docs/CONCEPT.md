# Alfred — Concept

## What Alfred is

Alfred is a self-hosted, always-on platform for autonomous personal AI agents, called **Dots**. Each Dot is an independent digital assistant with its own:

- personality and instructions
- persistent memory
- conversations
- scheduled tasks
- tools and permissions
- dedicated Linux execution environment with a persistent browser

Dots work **reactively**, responding to user instructions, and **proactively**, running scheduled tasks, monitoring information and notifying the user when something relevant happens.

## Core capabilities

### Persistent browser

Each Dot has its own persistent browser. It can interact with websites and authenticated services without dedicated API integrations. Tabs, cookies and sessions survive restarts.

### Human browser takeover

Through the web interface, the user can watch a Dot's browser live and temporarily **take control**: log in to a website, solve a CAPTCHA or do a manual step. They then **return control**. The browser session continues uninterrupted, and the Dot resumes with the same tabs and sessions.

### Web interface

A responsive web app (desktop and mobile) for:

- chatting with Dots
- configuring their behaviour, instructions and permissions
- inspecting and editing memory
- managing scheduled tasks
- reviewing activity history and cost
- answering approval requests
- live browser viewing and takeover

### Notifications

Dots can reach the user when the web app is not open, through push notifications to an installed PWA. Approval requests, task results and alerts all arrive this way.

### Independence from user devices

The platform runs as background services on a dedicated Ubuntu host. It does not depend on the user's devices, active SSH sessions or a desktop login session, and it starts automatically after a reboot.

## Guiding principles

1. **Untrusted content is the main threat.** Dots read web pages, emails and documents that may contain instructions aimed at the agent (prompt injection). Consequential actions require explicit user approval. Network access is restricted. Content from tools is treated as data, not instructions.
2. **Intelligence outside, execution inside.** Agent loops, LLM credentials and memory live in the central backend. Execution containers are disposable workers with no access to secrets or to other Dots.
3. **Durable by default.** Every agent run can survive a crash or reboot and resume where it left off.
4. **Bounded autonomy.** Every Dot has explicit limits on spending, steps and permissions. Proactive behaviour must never run away silently.
5. **Observable.** Everything a Dot does (model calls, tool calls, browser actions, costs) is recorded and inspectable.

## Non-goals (for now)

- Multi-user or multi-tenant operation. Alfred serves a single owner.
- Public internet exposure. Access is through Tailscale only.
- Dynamic provisioning or suspension of containers. Containers stay running by default; this is a later optimization.

See [ARCHITECTURE.md](ARCHITECTURE.md) for how this is built.
