# Worktrees

`/wt` lists Git worktrees and lets you switch or create one. Run it in an idle Pi session with session storage enabled.

| Command | Destination |
|---|---|
| `/wt experiment` | `.worktrees/named/experiment`, based on the current HEAD |
| `/wt #abc123` | `.worktrees/backlog/abc123`, based on the repository default branch |
| `/wt --fresh #abc123` | Require a new checkout; fails if the task already has one |
| `/wt --clean` | Release task claims or remove managed worktrees |

Opening a worktree forks the active conversation branch into a separate Pi session at the checkout root. The original session stays unchanged. Use `/resume` to choose an existing conversation. New worktrees start detached; create a branch before committing. Uncommitted files stay put.

Names use letters, digits, `_`, `-` and `.`, starting with a letter, digit or `_`. `#` requires a backlog item for this repository. Opening its managed worktree by ID or through the picker links the fork to that item. The base is the local branch matching `origin/HEAD`, falling back to its remote-tracking ref. Without `origin/HEAD`, use local `main` or `master`. No fetch or setup runs.

Creation adds `/.worktrees/` to the shared `.git/info/exclude`. Unmanaged worktrees outside the pool are switchable through the picker but never cleaned up by Pi.

## Backlog checkouts

`/wt` and Bakery share a pool. `.worktrees/backlog/ID` links to a Git worktree under `.worktrees/pool/N`. The task path identifies the Pi conversation, not the slot. Start Pi outside the pool and use `/wt #ID`. To resume after release, first reopen the task to restore its link. Existing real backlog directories stay separate until removed.

Keep the worktrees extension enabled. Pi keys project trust by physical path; the extension ignores slot-specific trust, but repository-wide trust still applies. Don't bypass the guard with `--approve` or by disabling extensions.

**A reused checkout is not pristine.** All ignored files, including executables, credentials and build outputs, can survive across tasks. Use `--fresh` before starting work that requires a clean environment. No setup or cache invalidation runs. Git conflicts with ignored files cause allocation to skip the slot. A matching HEAD is preferred, then a recently used checkout; the pool grows as needed and never evicts automatically. When skipped slots force a new checkout, `/wt` and Bakery worker logs summarize why.

## Cleanup

Space toggles, Enter reviews the selection, Esc cancels. Release detaches HEAD and removes only the task link. Finished or dropped claims are checked during allocation. `/wt --clean` also offers early release of unfinished interactive tasks with confirmation. **Removing an unused slot, named or legacy worktree deletes ignored files.**

Stop other processes before cleanup. Pi checks active sessions and same-user working directories, not open files, other users or commands running elsewhere. Checks cannot exclude concurrent changes. Use `git worktree lock .worktrees/pool/N` from the repository root to prevent release, reuse or removal.

Release, reuse and removal require a clean checkout with no worktree-specific refs. HEAD must be reachable from a local branch or a direct `refs/bakery/handoffs/<full commit ID>` ref pointing to that exact commit. Replacement objects, start pins, tags and remote branches do not count. Commits reachable only through reflogs may be lost. The current checkout, Pi process directory, locked worktrees and checkouts containing other worktrees or active Pi storage are protected. Branches, sessions and backlog items are kept.

Existing released slots are checked automatically. If HEAD lacks protection, inspect `git -C .worktrees/pool/N log -1` from the repository root. Preserve wanted work with `git -C .worktrees/pool/N branch rescue-N HEAD` before retrying. Do not reset the checkout or fabricate a handoff.
