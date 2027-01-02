# Backlog

Tracks repository-labeled work across sessions, with parent/child plans, dependencies, and lifecycle status. Ask the agent to record longer-lived work here rather than in session notes or todos.

The footer shows open and in-progress counts, including blocked items, plus any items in review.

## Slash commands

- `/backlog [repository path|all]` — List active items. `▶` marks the session’s item.
- `/backlog ID` — Associate and display an item. `/backlog clear` removes the association. Use `/pause` first if autonomy is armed or active.
- `/backlog-sync` — Retry exports and reconcile logs already on disk. Does not run Unison.
- `/backlog-conflicts` — Review conflicting batches and choose a version or defer.
- `/backlog-guidance ID` — Review inherited sources and edit local evaluator guidance, optionally starting from a preset. Clear the editor to remove local guidance. Requires auto-approve.
- `/backlog-graph <item ID> [--only] [--depth n] [--html|--svg|--png]` — Save and open the item's connected graph (HTML wrapper with themed background by default, or raw SVG/PNG with `--svg`/`--png`; flags may precede the ID). Requires Graphviz `dot` and macOS `open` or Linux `xdg-open`; the notification reports the saved path even if opening fails.

The footer shows `#ID` across reloads, tree navigation and resumes. Association does not assign work or change status. It applies [evaluator guidance](../auto-approve/README.md) from ancestors, the item, then the session.

## Agent tools

- `backlog` — List, read, add, update, append to, or delete items in atomic batches of up to 20 operations. Supports repository/status/text filters, parent links, dependencies, and revision-checked updates. Legacy `approved` items read as `open`; status grants no permissions.

`list` with `pr: "owner/repo#123"` or a GitHub PR URL finds the owning Bakery delivery root, including `done` and `dropped` items by default. `in_review` satisfies dependencies regardless of worker activity. The owner supervises from checkpoint through verified merge. Read the item for policy, authority, feedback requests, worker merge holds and stack deadlines. Use [Bakery's PRs tab](../../bakery/README.md#pull-requests) to refresh GitHub observations, grant supervised permissions or confirm a held autonomous destination. Message the owner for steering, not permission. Only the worker can finish delivered work.

Only an interactive agent with explicit user agreement may drop an unfinished PR owner, including after a checkpoint. Resolve outstanding follow-up, unfinished descendants and active dependents first. Dropping preserves PR ownership and history; it neither accepts the work nor authorizes GitHub changes.

`read` with `id` returns metadata, relationships, current Bakery state, outstanding requests and the complete body (50,000 UTF-8 bytes maximum on write). For history, add one selector:

- `section: "messages"` — Thread IDs, participants, versions, reply status and latest previews.
- `threadId` — One complete conversation in chronological order.
- `section: "checkpoints"` — Checkpoints and child integrations.
- `section: "deliveries"` — Delivery evidence and cleanup.

Sections show newest entries first and share a 2,000-line / 50 KiB batch limit with lists and mutation results. Default reads and individual conversations are exempt.

In interactive Pi, use `message` (`id`, `text`) to steer any active Bakery item, including running children. Pass `threadId` to continue this session’s conversation. Set `needsReply: true` to request a response and show the wait in Background tasks. The next worker reply wakes this session or queues during a turn. It satisfies all outstanding requests on that thread; ordinary messages don’t cancel them. Continue working or end your turn without polling. Closing, switching or reloading clears waits. Anyone can read a conversation on either item, but only its participants can write. Steering grants no permissions and does not answer Inbox questions.

Dropping or unassigning work closes its conversations and clears reply obligations. Drop rather than delete items that store message history.

At your explicit request, an interactive agent can answer an ordinary Inbox question with `reply` (`id`, `threadId`, `version` from `read`, and `text`). Replies identify the session and reject stale thread versions. Answer guidance requests yourself in Bakery.

Bakery task workers can read all items but only maintain their assigned item and descendants. New children default to the worker’s repository and inherit assignment unless added with `assignedTo: ""`. Workers may specify `repos` only on creation. The first label selects the home repository; other labels grant no permissions. To delegate an unassigned open direct child, update only `assignedTo` to `"bakery"`. Same-home delegation pins the worker’s committed tip; other homes deliver independently. Worker `deliver` publishes implementation (`in_review`); `finish` delivers if needed and completes responsibility after children finish and owned PRs merge; subagents have read-only backlog access.

Parent links allow five levels, counting roots as level one. Migration preserves deeper legacy paths. New or changed parent links must fit the entire subtree within the limit.

Set `rigor` on add/update to `standard` (default) or `thorough` (independent plan and implementation review). New children inherit their parent's rigor unless overridden. Bakery applies it at worker launch, including resumes. It grants no permissions.

Use `assignedTo` on add/update or as an exact list filter. `""` means unassigned. New children inherit the parent's current assignee unless overridden. Reassignment and reparenting never propagate. Assignment grants no permissions and does not affect status.

Interactive `add` and `update` accept `startPaused: true` only when newly assigning work to Bakery (including inherited assignment on `add`). Assignment and pause are saved together. Resume with Space in Bakery’s Tasks view, not through the tool.

Setting a child to `in_progress` or `done` automatically moves every `open` ancestor to `in_progress` and logs the triggering descendant. Other ancestor statuses are preserved. This tracks progress without approving additional work. Parent completion remains manual; the tool prompts a Done-criteria check when all children are `done` or `dropped`.

## Repository labels

Worktrees share their main repository's label. Local filesystem remotes (paths or `file://` URLs) are followed recursively; network and invalid targets are ignored. All local remotes must converge on one repository. A cycle, conflicting destinations, or the 100-repository traversal limit falls back to the original shared worktree root. Existing item labels are not migrated.

## Protect Bakery work

In `<agent-dir>/extensions/backlog.json`, list primary checkouts or directories containing them:

```json
{ "protectedRoots": ["~/repos/private", "/work/client"] }
```

Omitting the file or field means `[]`. Use absolute or home-relative paths. Invalid or unreadable configuration blocks all agent mutations, not reads.

Only sessions started inside a protected root (including its linked Git worktrees) can assign or modify Bakery items there. The most specific root wins. Subagents inherit the originating session, not their requested directory. Local clone remotes can determine the target label but never grant authority. An item spanning distinct protected roots requires human intervention.

The backlog tool checks each operation, including inherited assignments, ancestor progress and changes to a direct Bakery child’s delivery mode. A denial cancels the batch. Unassigned work and dependency links remain available unless they write protected Bakery items. This applies to interactive and noninteractive agents, including Bakery workers, not direct human UI actions. It is not filesystem isolation: protect the config, store and Git metadata from untrusted writes.

## Storage and graphs

[Deferred schema changes](SCHEMA.md)

Items live under `<agent-dir>/backlog` by default; `PI_BACKLOG_DIR` overrides it. `<agent-dir>` defaults to `~/.pi/agent`, or `PI_CODING_AGENT_DIR`.

### Compact history upgrade (SQLite v2)

Before first upgraded access **even for reads**, stop all Pi and Bakery processes and transfers, then back up every backlog directory. Opening a store upgrades SQLite in place. The version check cannot fence already-open clients. Upgrade every machine before resuming sync.

Existing history stays intact. New edits can reference earlier text in the same writer's log. To roll back, stop processes and transfers and restore matching pre-upgrade databases and journals on every machine with the old code. This loses subsequent changes. Never lower the SQLite version.

### Cutover and recovery

Stop all Pi and Bakery processes. Back up both machines' backlog directories and reconcile legacy Markdown and `costs.sqlite` **before upgrading**. A file sync cannot merge divergent cost databases. Start upgraded Pi on one machine only. With no synced history, startup imports legacy items and costs, verifies the exported baseline and archives originals in `local/legacy/`. Fix any reported invalid input and retry. Do not run old writers against this directory.

Run `/backlog-sync` and check for pending exports and errors. Sync **only `sync/`** to the second machine before its first upgraded startup. Complete history takes precedence over local legacy files, which are archived without merging. Never copy `local/` (SQLite and installation identity), `.bakery/` or runtime locks between machines. Protect logs like the database: they contain historical guidance and rejected changes.

For a rebuild, stop writers after confirming all local commits were exported, back up the whole directory, and preserve `local/identity` and complete logs. Move `local/backlog.sqlite` and its `-wal` and `-shm` sidecars aside together. Restart to replay. A local check cannot detect an entirely missing writer or an unseen latest tail. **Unexported changes cannot be recovered from logs.** To roll back, stop writers, preserve the upgraded store separately and restore the pre-upgrade files with matching old code. The backup excludes later work.

### Offline use

Each installation starts at `sync/<id>/000001.jsonl`. Once a segment reaches 10 MiB, the next transaction starts `000002.jsonl`, and so on. Transactions stay whole, so segments can exceed 10 MiB. Closed segments and existing oversized logs stay intact. Keep and transfer every segment: later edits can reference earlier text.

Startup and `/backlog-sync` import complete transactions. After a transfer, run the command in an open session. If history is missing or partial, finish the transfer and retry. For invalid or incompatible records, preserve all copies and restore intact logs or upgrade before retrying. Do not edit logs. A pending export means the change committed locally: fix the reported storage problem and retry sync, not the mutation.

Conflicting work is blocked. Review the entire batch in `/backlog-conflicts`: **Keep local** or **Accept incoming** records a decision for all replicas. **Defer** preserves both alternatives. Sync again to share the decision. Unrelated work can continue.

Interactive and Bakery sessions record new Pi usage in the local database, keyed by session and entry. Turns, tools, summaries, subagents and background calls use the association at dispatch when available; other usage uses the association at append. Clearing the association stops charging new work. Reloads and resumes skip history, so a crash can lose unflushed usage. Only Bakery displays item costs; writes leave item revisions and notifications untouched.

Only the human editor can set `guidance`. Reparenting changes inherited guidance. Reopening a done item clears its local guidance and records it in the log. Items with local guidance cannot be deleted through the tool. Keep the store private and outside agent-writable paths. Enable the [sandbox](../sandbox/README.md) for shell isolation; unsandboxed processes run with your file permissions.

`--only` selects the item and its descendants, excluding ancestors and external dependencies. `--depth n` displays the first n hierarchy levels (a positive integer), starting at the connected component's top-level parents, or at the given item with `--only`. Depth 1 shows only those roots. Dependencies on hidden descendants attach to their nearest displayed ancestors; duplicate arrows and self-loops are omitted, but cycles between distinct items are retained. The 200-item limit applies after filtering.

Graph boxes nest parents and children; dashed arrows point from prerequisite to dependent, excluding ancestor/descendant dependencies. Labels show IDs, titles, statuses, and repositories. Graphs default to a light theme (white background); set `{"graphTheme":"dark"}` (or `"theme":"dark"`) in `<agent-dir>/extensions/backlog.json` for the dark theme (black background, violet `in_progress`).
