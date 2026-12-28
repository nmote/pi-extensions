# Bakery

Run `./scripts/bakery` in this checkout with the repository dev dependencies and matching `pi` on PATH. Run one instance per shared backlog. **Reload all Pi sessions that write backlog items first**: older writers discard Bakery metadata. Don't roll back writers over those items.

Assign an open or in-progress item to `bakery` through `backlog`. This queues the described work across all repositories, without granting new permissions. Specify one local Git repository, scope, validation and handoff. Prefix the title with `[non-code] ` only for findings instead of code. Children inherit assignment at creation. Explicit prerequisites must be done, not dropped. Bakery prioritizes supervisor replies, then ready descendants, awakened tasks, in-progress tasks and new work.

On startup, Bakery creates `~/.pi/agent/bakery.json` (or its equivalent in the configured Pi agent directory) with an empty `repositories` object if missing. In Tasks, Bakery prompts once per unconfigured repository. Press `1` for local or `2` for PR, then Enter to save. Escape defers; `p` reopens the prompt. You can also edit the file using canonical backlog repository paths:

```json
{"maxWorkers":2,"repositories":{"~/repos/pi-extensions":{"delivery":"local"},"~/repos/work":{"delivery":"pr"}}}
```

`maxWorkers` is a positive integer read at startup. It defaults to `2` even when omitted; set `1` for serial execution. Task and supervisor-answer workers share the limit. Subagents and suspended tasks don't count. Bakery fills free slots without preempting runs. Independent tasks, including siblings, can run in the same repository. A task never runs alongside its supervisor-answer session or an ancestor.

Missing or invalid policy blocks pickup, including children. Bakery selects `origin` if present, otherwise the alphabetically first remote. It checks that remote’s cached `HEAD`, then queries only that remote. Worktrees start from the local default branch if present, otherwise its remote-tracking ref. Without remotes the primary checkout must be on `main` or `master`. Inspect held items and retry after fixing discovery failures.

- **Tasks:** `j/k` select, `h/l` fold, `Ctrl-U/D` scroll details. `Tab` switches views.
- **Inbox:** `a` answer; `e` edit evaluator guidance. `Ctrl-S` saves, Escape cancels. Guidance requests require a human reply here. Editing policy and replying are separate; neither grants filesystem access.
- **Workers:** Running Pi sessions appear first, then suspended sessions, then the 20 most recently completed sessions. During this Bakery process, resuming a session preserves its last 200 activity entries and scroll position. `Ctrl-U/D` scrolls; return to the bottom to follow. Time excludes suspension, tokens accumulate across runs, and cost is Pi’s session total. Use `j/k` to select a session, `x` to interrupt or `r` to retry after inspecting the error and workspace. Check the task ID and confirm with `y`. Interruptions and failures hold only that task until retry or restart. `q` then `y` stops all workers and exits; `n` or Escape cancels.

Review `.worktrees/backlog/ID`, branch `bakery-ID`, and delivery evidence in `backlog read`. Parents integrate child branches. An item without a Bakery-assigned parent is an execution root. For code roots, `local` authorizes rebase and fast-forward of the clean primary checkout on its default branch. Bakery serializes landings per repository. Workers resolve rebase conflicts in their task worktrees and revalidate after rebasing. Keep the primary checkout idle during delivery. `pr` roots are blocked pending draft PR support. Bakery never pushes.

After a recorded code delivery and worker shutdown, Bakery tries once to remove the managed task checkout, including ignored files, even if opened through `/wt`. It keeps child and PR branches, and deletes a local task branch only when the target preserves the delivery. Sessions are kept. `backlog read` reports cleanup separately. Active, changed or unsafe checkouts stay in place; inspect them before manual cleanup. Keep the checkout idle or use `git worktree lock` to prevent removal: Git cannot exclude concurrent edits.

Resuming reuses the workspace and, when present, the Pi transcript under `<agent-dir>/bakery/sessions`. After a crash, Bakery refuses startup if another scheduler may own the backlog or a worker or Bash process group survives. Inspect the reported host, PID and marker before stopping any leftover processes. Don't delete live markers or locks. A surviving group keeps its slot reserved until you stop it and retry. Check for stale backlog and Git locks, including `.git/bakery.lock`. Remove a stale lock only after verifying no workers or Git operations remain, then restart Bakery. Leave interrupted task rebases and staged fast-forwards intact. Recover the interrupted delivery before landing another task in that repository.

Use an authenticated default model and `/small-model`, auto-approve in auto mode, and the intended [sandbox](../exts/sandbox/README.md) default. No project extensions, MCP, Vibe, cloud dispatch, or per-call approval. Native shell commands have your permissions; tool checks aren't isolation. A sandbox blocking shared Git metadata can prevent delivery. Review blockers rather than bypassing the sandbox. There is no task time or spending cap.
