# One ongoing conversation per agent

Each agent has a single, never-ending conversation instead of separate threads.
Messages an agent starts on its own land in the same thread, and continuity
comes from memory and compaction. Separate topics get separate agents.

## Detail
- Rejected multiple conversations per agent: it raises the question of where
  agent-initiated messages go and splits what the agent knows across threads.
