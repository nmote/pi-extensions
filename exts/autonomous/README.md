# Autonomous mode

Associate an item with `/backlog <id>`, then use `/autonomous` during a run or while waiting for subagents or background Bash jobs to activate autonomy without steering the agent. The first nudge delivers the guidance. If no work is outstanding, the command arms autonomy and sends the guidance alongside your next prompt. Wait for queued messages to clear before enabling autonomy.

Autonomy grants no approvals. The footer shows whether the objective is armed or active. Use `/pause` before changing or clearing the association.

After a final response, Pi nudges the agent to continue unless the item is done, dropped or unreadable. Outstanding subagents and background Bash jobs deliver their own results instead. Successful runs have no nudge, time or cost limit.

After Pi finishes its own retries, one provider error allows the usual nudge. A successful settlement resets the count. Two consecutive errors stop autonomy, regardless of cause. The footer shows `Autonomy aborted: <id>`. Background results can still arrive but do not reactivate autonomy.

`/pause` stops nudges without cancelling current work or background result delivery. Steering messages, queued follow-ups and new prompts while idle keep autonomy active. Aborts stop nudges immediately. The agent can call `autonomy_escape` when a blocker prevents all authorized progress.

While autonomy is active, each successful compaction prompts the agent to reconsider its approach against the original objective. This nudge doesn’t start a turn on its own.

Compaction and `/reload` preserve the mode while the same item is associated. Reopening, forking or navigating session history restores the objective paused. Restoration never sends a nudge on its own.
