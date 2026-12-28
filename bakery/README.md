# Bakery

Run `./scripts/bakery` in this checkout with the repository dev dependencies and matching `pi` on PATH. Run one instance only. **Reload all Pi sessions that write backlog items first**: older writers discard Bakery metadata. Don't roll back writers over those items.

Assign an open or in-progress item to `bakery` through `backlog`. This queues the described work across all repositories, without granting new permissions. Specify one local Git repository, scope, validation and handoff. Prefix the title with `[non-code] ` only for findings instead of code. Children inherit assignment at creation. Explicit prerequisites must be done, not dropped. Bakery prioritizes supervisor replies, then ready descendants, awakened tasks, in-progress tasks and new work.

On startup, Bakery creates `~/.pi/agent/bakery.json` (or its equivalent in the configured Pi agent directory) with an empty `repositories` object if missing. In Tasks, Bakery prompts once per unconfigured repository. Press `1` for local or `2` for PR, then Enter to save. Escape defers; `p` reopens the prompt. You can also edit the file using canonical backlog repository paths:

```json
{"repositories":{"~/repos/pi-extensions":{"delivery":"local"},"~/repos/work":{"delivery":"pr"}}}
```

Missing or invalid policy blocks pickup, including children. Bakery resolves `origin/HEAD`, then queries origin; without remotes the primary checkout must be on `main` or `master`. Inspect held items and retry after fixing discovery failures.

- **Tasks:** `j/k` select, `h/l` fold, `Ctrl-U/D` scroll details. `Tab` switches views.
- **Inbox:** `a` answer; `e` edit evaluator guidance. `Ctrl-S` saves, Escape cancels. Guidance requests require a human reply here. Editing policy and replying are separate; neither grants filesystem access.
- **Workers:** `x` interrupt, `r` retry after inspecting the error and workspace. Interruptions and failures hold the task until retry or restart. `q` then `y` shuts down; `n` or Escape cancels.

Review `.worktrees/backlog/ID`, branch `bakery-ID`, and delivery evidence in `backlog read`. Parents integrate child branches. An item without a Bakery-assigned parent is an execution root. For code roots, `local` authorizes rebase and fast-forward of the clean primary checkout on its default branch. Keep the checkout idle during delivery. `pr` roots are blocked pending draft PR support. Bakery never pushes.

After a recorded code delivery and worker shutdown, Bakery tries once to remove the managed task checkout, including ignored files, even if opened through `/wt`. It keeps child and PR branches, and deletes a local task branch only when the target preserves the delivery. Sessions are kept. `backlog read` reports cleanup separately. Active, changed or unsafe checkouts stay in place; inspect them before manual cleanup. Keep the checkout idle or use `git worktree lock` to prevent removal: Git cannot exclude concurrent edits.

Resuming reuses the workspace and, when present, the Pi transcript under `<agent-dir>/bakery/sessions`. If a worker group survives a crash, inspect it and stop it before restarting work. Check for stale backlog and Git locks before retrying. Leave an interrupted task rebase or staged fast-forward intact for recovery.

Use an authenticated default model and `/small-model`, auto-approve in auto mode, and the intended [sandbox](../exts/sandbox/README.md) default. No project extensions, MCP, Vibe, cloud dispatch, or per-call approval. Native shell commands have your permissions; tool checks aren't isolation. A sandbox blocking shared Git metadata can prevent delivery. Review blockers rather than bypassing the sandbox. There is no task time or spending cap.
