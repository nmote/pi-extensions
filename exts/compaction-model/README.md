# Compaction model

`/compaction-model` selects an authenticated model for automatic compaction and `/compact`. The choice persists in `~/.pi/agent/extensions/compaction-model.json`, independently of `/small-model`. Choose a model whose provider can receive your session history and whose context fits it.

Pi warns if no model is selected. Missing or failed selections fall back to the active model. If that fails, Pi handles compaction normally. Cancellation stops the operation.

The extension keeps Pi's recent-message boundary and summarizes the older history and any partial turn together. It targets 6–8k tokens for complex sessions, without truncation. The handoff focuses on current work rather than cumulative file lists. `/compact` instructions guide the handoff; `/tree` is unaffected.
