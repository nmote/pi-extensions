# Autonomous mode

Run `/autonomous <backlog-id>` during a run or while waiting for subagents or background Bash jobs to activate autonomy without steering the agent. The first nudge delivers the guidance. If no work is outstanding, the command arms autonomy and sends the guidance alongside your next prompt. Wait for queued messages to clear before enabling autonomy.

Autonomy grants no approvals. The footer shows whether the objective is armed or active. `/autonomous` shows the last stop reason.

After a final response, Pi nudges the agent to continue unless the item is done, dropped or unreadable. Outstanding subagents and background Bash jobs deliver their own results instead. There is no retry, time or cost limit on nudges.

`/pause` stops nudges without cancelling current work or background result delivery. Steering messages, queued follow-ups and new prompts while idle keep autonomy active. Aborts and terminal provider errors stop nudges. The agent can call `autonomy_escape` when a blocker prevents all authorized progress.

Compaction and `/reload` preserve the mode. Reopening, forking or navigating session history restores the objective paused. Restoration never sends a nudge on its own.
