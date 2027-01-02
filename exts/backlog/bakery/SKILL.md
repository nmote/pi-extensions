---
name: bakery
description: Use when assigning work to Bakery, checking a handoff, steering a worker, handling a Bakery reply, or relaying an Inbox decision in interactive Pi.
---

# Bakery

Use Bakery for work that should continue independently of this session. Use the `backlog` tool to coordinate it. Tracking work in the backlog and asking Bakery to execute it are separate decisions.

## Hand off work

Assign work only at the user's request. Look for an existing item and read it before assigning it. For new work, agree on the title and scope first.

Write the handoff for a worker that hasn't seen this conversation. Include one local Git repository, the goal, relevant files, decisions and constraints, how to verify the result, and what to deliver. For findings instead of code, start the title with `[non-code] `.

Check that the worker will have what it needs. Workers use separate worktrees; root tasks normally start from the default branch. Don't rely on uncommitted changes or later parent commits: same-repository children can start from the parent's commit at delegation. Dependencies delay pickup but don't integrate changes, so explain how to use prerequisite results. Children inherit assignment unless explicitly left unassigned.

Only at the user's request, set `supervision` on `add` or `update` to `"supervised"` or `"autonomous"`, or use `"default"` for the home repository's setting (otherwise supervised). Never infer autonomy from assignment, rigor or PR delivery. Children copy only explicit overrides at creation, even across repositories and through handoffs. Policy freezes at first provisioning. Only the PR delivery root's policy governs its PRs.

If the user wants work queued but not started, include `startPaused: true` with `assignedTo: "bakery"` in the same `add` or `update`. The hold covers descendants and survives restarts. Tell the user to press Space on the item in Bakery’s Tasks view to resume.

Give the user the item ID and distinguish paused, queued and running work.

## Coordinate while work runs

If the user asks you to monitor a task or intervene, read the item's progress. Use `read` with `section: "messages"` to find thread IDs, then `read` with `threadId` for the conversation. If the record answers the user's question, report it directly. Otherwise, use `message` on the active item doing the work, including a child when appropriate. Pass this session's `threadId` for follow-ups.

Send corrections or new context as one-way notes. Set `needsReply: true` when you need information to make a decision or answer the user. Continue independent work or end your turn; don't poll. The next reply wakes this session or queues during a turn. Switching, closing or reloading clears notification waits, but the message thread remains on the backlog item.

When a reply arrives, check it against all outstanding questions in that thread. One reply clears the wait for all of them. Follow up on anything unresolved, then relay the result or blocker to the user. Before reporting completion, verify the item's status and delivery evidence. A reply or checkpoint isn't final delivery.

## Follow up on a PR

Use `list` with `pr: "owner/repo#123"` or the GitHub PR URL. This includes `done` and `dropped` owners. Read the owning item and its `checkpoints` and `deliveries`, not just the orchestration parent or original implementer.

Owners supervise from checkpoint through verified merge. Bakery checks outstanding PRs every two minutes and notifies owners of changes. Supervised owners require separate confirmations in Bakery's PRs tab for ready, actionable human feedback and merge. Autonomous owners have standing authority for routine decisions; only `m` in PRs can manually confirm a held destination, not an Inbox reply. For steering, `message` the owner; steering grants no permissions.

Publication isn't acceptance. An `in_review` item satisfies dependencies during follow-up. The owner verifies landed changes (including restacks and squashes) and finishes after every recorded PR merges and children finish. Don't mark it done interactively or infer acceptance from closure or replacement.

With explicit user agreement, `update` an abandoned PR owner to `dropped` after a PR checkpoint or in `in_review`. First resolve outstanding follow-up, unfinished descendants and active dependents. Only an interactive agent can do this. Dropping preserves ownership and history; it doesn't accept the work or authorize any GitHub changes.

## Handle decisions

Steering messages can't grant permissions or resolve Inbox questions. The user must answer evaluator guidance requests in Bakery.

Only at the user's explicit request, answer an ordinary Inbox question with `reply`. Read the thread first and pass its `version` with the user's answer. If the version is stale, reread the thread and confirm the answer still applies before retrying.
