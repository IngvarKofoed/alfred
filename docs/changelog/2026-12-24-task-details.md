# Task instructions and notes shown in the Tasks panel

Each task in the Tasks panel now has **Show details**, which shows its instructions (the prompt each run starts from) and its notes (what runs carry over to the next run), as plain text. Before, you couldn't see either, even though Unlock asks you to check them first.

## Detail
- Read-only: only the agent changes a task's instructions and notes, with `update_task`. The data was already in the task list response, so no backend change was needed.
