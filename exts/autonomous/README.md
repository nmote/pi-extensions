# Autonomous mode

Run `/autonomous <backlog-id>` while idle to arm autonomy. Your next prompt starts work with the autonomy guidance alongside it. This grants no approvals. The footer shows whether the objective is armed or active. `/autonomous` shows the last stop reason.

After a final response, Pi nudges the agent to continue unless the item is done, dropped or unreadable. Outstanding subagents and background Bash jobs deliver their own results instead. There is no retry, time or cost limit on nudges.

`/pause` stops nudges without cancelling current work or background result delivery. Steering messages keep autonomy active. Queued follow-ups, new prompts while idle, aborts and terminal provider errors stop nudges. The agent can call `autonomy_escape` when a blocker prevents all authorized progress.

Compaction and `/reload` preserve the mode. Reopening, forking or navigating session history restores the objective paused. Restoration never sends a nudge on its own.
