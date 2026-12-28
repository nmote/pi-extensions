# Worktrees

`/wt` lists Git worktrees and lets you switch or create one. Run it in an idle Pi session with session storage enabled.

| Command | Destination |
|---|---|
| `/wt experiment` | `.worktrees/named/experiment`, based on the current HEAD |
| `/wt #abc123` | `.worktrees/backlog/abc123`, based on the repository default branch |
| `/wt --clean` | Select managed worktrees to remove |

Opening a worktree forks the active conversation branch into a separate Pi session at the checkout root. The original session stays unchanged. Use `/resume` to choose an existing conversation. New worktrees start detached; create a branch before committing. Uncommitted files stay put.

Names use letters, digits, `_`, `-` and `.`, starting with a letter, digit or `_`. `#` requires a backlog item for this repository. Opening its managed worktree by ID or through the picker links the fork to that item. The base is the local branch matching `origin/HEAD`, falling back to its remote-tracking ref. Without `origin/HEAD`, use local `main` or `master`. No fetch or setup runs.

Creation adds `/.worktrees/` to the shared `.git/info/exclude`. Worktrees created outside `/wt` are switchable through the picker but never cleaned up by Pi.

## Cleanup

Space toggles, Enter reviews the selection, Esc cancels. **Removal includes ignored files.** Stop other processes using the worktrees before confirming. Pi rechecks each selection, but Git cannot atomically exclude concurrent changes.

Cleanup requires a clean checkout with no worktree-specific refs and a local branch containing the current HEAD, even when detached. Commits reachable only through reflogs may be lost. The current checkout, Pi process directory, locked worktrees and checkouts containing other worktrees or active Pi storage are protected. Branches, sessions and backlog items are kept.
