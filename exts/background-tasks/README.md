# Subagents and background jobs

Delegates focused work to isolated Pi and Vibe children that retain context for follow-up tasks. A batch can mix backends. Partition write-capable tasks that share a worktree, and keep delegated files reserved until the task finishes or cancellation completes. Model calls may incur costs.

## Background Bash

Use `bash({ command: "npm test", run_in_background: true })` for independent work. Approval happens before launch. The tool returns a job ID immediately; the result arrives automatically with Pi's usual output limits. Use `bash_status({ id: "b1" })` to inspect partial output or omit `id` to list active and recent jobs. `bash_cancel({ id: "b1" })` stops a job without waking the agent. Don't poll for completion.

The parent overrides Pi's stock `bash` tool. Avoid combining this with other Bash overrides. Managed children keep their own shell tools so jobs can't outlive an assignment.

Bash jobs share subagent delivery and shutdown rules. Aborting stops running jobs, not their side effects. Restoring a history reports interruptions without rerunning commands. `bash_status` retains the 32 most recent finished jobs on that branch, including interrupted jobs marked cancelled.

## Slash commands

- `/jobs` — Inspect active Bash jobs and subagents. `/jobs cancel <id|all>` stops running work and leaves idle children available.

- `/subagents` — Show child status. `/subagents live` opens the full live view in the TUI. `/subagents cancel <id|all>` ends children.
- `/subagent-models [execution|judgment [clear|effort <level|clear>]]` — Show preferences, pick a model for a slot, or clear that slot. Use `effort <level>` to set its thinking-level recommendation and `effort clear` to remove only that recommendation. Levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Set a model before setting effort; changing the model preserves effort.
- `/_subagent-task` — Internal child-only approval-policy update; not for manual use.
- `/_subagent-handshake` — Internal child-only protocol check; not for manual use.
- `/_subagent-fast` — Internal child-only Fast preference update provided by [fast-mode](../fast-mode/README.md); not for manual use.

## Agent tools

- `subagent` — Dispatch one task or up to eight concurrent tasks. Each task requires exactly one configured `slot` or explicit `model`. Use `model: "inherit"` for the session model. Thinking level and cwd are optional. For specialized work, name the skill in the task, e.g. `Use the correctness-reviewer skill to check cancellation races in manager.ts. Report findings only.` Paths outside the parent's directory tree require your direct approval after resolving symlinks, before dispatch.
- `message({to: id, text})` — Queue a clarification for a running direct Pi subagent without starting a task or granting permissions. Delivery is not guaranteed if the task finishes concurrently. Vibe does not support steering; wait for completion. Bakery workers can also message Bakery destinations; `thread` and `needsReply` apply only there. Interactive sessions use `backlog` for Bakery messages.
- `subagent_continue` — Dispatch a related task or answer a blocking question for an eligible child with a usable saved session.
- `subagent_status` — List children in one line each, active first, then resumable. Pass an ID for progress, latest outcome, and usage.
- `subagent_cancel` — Stop a child and wait for cleanup, or omit the ID to stop all live children. Cancellation dismisses pending dialogs in the TUI and does not send a second failure notification. Pi's RPC protocol cannot close a client's dialog; cancellation releases the server queue and ignores late replies.

Dispatch tools validate the request and return accepted child IDs, task numbers, and statuses without waiting for child model work. Acceptance is not success: pre-dispatch errors are tool errors, while later startup or execution failures arrive as outcomes. Tool approval and session guidance still route through the parent after dispatch.

Choose by what the child must decide, not task size. Use `execution` for well-specified work you can verify, such as applying a refactor across many files. Use `judgment` to identify risks, weigh tradeoffs, or resolve ambiguity, even in a one-line change.

Model and effort preferences are saved in `<agent-dir>/extensions/subagent-models.json`. `thinkingLevel` overrides any saved effort.

## Outcome delivery

The parent receives each task's result or failure automatically after its dispatch acknowledgment is recorded. A busy parent receives it at the next safe opportunity, normally after the current tool batch and before the next model request; an idle parent wakes automatically. Notifications identify the child and task, include bounded output, and point to available detail. No polling is needed, and a result is never held for a sibling.

A child that returns **Blocked:** has finished its task and is idle. The question arrives like any other result. Answer with `subagent_continue`, asking the user first when needed.

- **Interactive and RPC:** You can send input while children work. RPC clients should stay connected and keep reading after `agent_settled`; child outcomes can start another turn without an additional prompt.
- **Print and JSON:** One-shot runs wait for active tasks and undelivered outcomes, without a timeout or model calls just to wait. Retained idle children do not delay exit. Abort or graceful shutdown interrupts the wait. JSON streams events as they occur; print mode emits its final response only when the run finishes.

## Lifecycle

Each child process must match the parent's loaded protocol version and acknowledge a handshake before model execution, including after resume. A mismatch stops the child: run `/reload` in the parent, then restart the child. Handshake timeouts and missing acknowledgements are reported separately. Protocol versions change only for incompatible wire-format or approval-policy changes.

Successful children remain idle for related follow-up work, retaining their conversation (subject to Pi compaction), instructions, model, thinking level, cwd, and tools. Each follow-up inherits the parent's current approval mode and guidance. Exact-call approvals persist; one-shot approvals expire between tasks. Cwd approval lasts for the child's lifetime.

The parent's current Fast preference is inherited before launch and each continuation. Off explicitly clears inherited Fast state; unsupported child models silently ignore Fast. Changes during an assigned task take effect at the next boundary, not immediately. Inheritance is limited to managed subagents, not independent sessions or background model calls. If Fast is on but the child lacks its update command, the operation fails before starting or resuming model work.

Aborting a parent run stops all active children, including tasks dispatched on earlier turns, without waking the parent for cancelled work. Idle children remain reusable. If the parent is already idle, use `/subagents cancel <id|all>` to stop background work. Cancellation does not undo edits.

Shutdown, `/reload`, session switches, and history navigation (including `/tree`) stop work belonging to the departing history. Reusable children retain saved sessions under `<agent-dir>/subagents`. On restore, missed outcomes can wake the parent only in their original history. Recorded outcomes are not repeated, and cancelled or superseded questions are not revived.

Restoring a history adds one notice to the parent’s context for interrupted tasks, including continuation availability. It neither starts a turn nor retries work. Explicit cancellations are excluded. Failed or cancelled children with a usable saved session can recover through explicit `subagent_continue`; consider side effects before continuing. Recovery reopens the session with the current approval policy and notes the interruption. Explicitly loading a Vibe session may resume unfinished work. Status reports recovery eligibility and the saved session path. Protocol or approval-policy failures and missing or unreadable sessions cannot be recovered.

## Interactive display

- **Dispatch receipts** show which tasks were accepted. Expand with `Ctrl+O` for the full assignments.
- **Live status** appears above the editor while tasks run. `Alt+J` or `/jobs` opens the scrollable inspector for all tasks. Press `Alt+J` or `Esc` to close it. Elapsed time advances every second; costs and context update as the backend reports them. `30.0%/200k` means 30% of a 200k context window; `?` means unavailable.
- **Outcome cards** show elapsed time and either Bash exit status or subagent usage. `Ctrl+O` expands captured output or child activity.
- **Footer** counts active and retained idle children and running commands, for example `[subagents: 1 active · 0 idle] [bash: 2 running]`.

## Usage

Pi records reported subagent usage independently of outcome delivery, including on failure, cancellation, and orderly shutdown. `/session` breaks it out per assigned model (`subagent/<provider>/<model>`), separate from the main session; `subagent_status` shows latest-task and lifetime totals. Under orderly operation, each reported delta is counted once across session branches, even if the child is pruned. Recording failures are reported and pending usage is retried. Tool acknowledgments and status snapshots carry no child usage.

`<agent-dir>` defaults to `~/.pi/agent`; `PI_CODING_AGENT_DIR` overrides it.

## Mistral Vibe backend (vibe-acp)

`subagent({ task, model: "vibe/mistral-large-4-0" })` runs Mistral Vibe through its `vibe-acp` ACP v1 binary as a supervised subagent alongside Pi children, using the same tools and lifecycle (`subagent_continue`, `subagent_status`, `subagent_cancel`). Because `vibe-acp` is a Mistral harness driven over its sanctioned ACP interface, its usage draws on the Mistral Vibe allowance (per Mistral's Dec 2026 allowance policy) — it is not a way to route API-key usage around allowances. Tested with `vibe-acp` 3.1.4. When ACP usage updates carry no cost (Vibe omits cost for allowance-covered, price-0 models), Pi computes notional cost for the token delta from its own model-registry prices, resolving the run's Vibe model alias to a Pi model id through the hardcoded `VIBE_TO_PI_MODEL` map in `vibe.ts` (update it when vibe's model catalog changes), so spend is still tracked. Notional and ACP-reported (pay-as-you-go) costs accumulate into the same displayed total, with no distinction between them. Vibe sessions also receive the global agent config (`AGENT_CONFIG.md` from the agent-config extension, wrapped in `<global_user_instructions>`) appended to the system prompt pi sends over ACP, matching the context pi children get from their own agent-config instance.

- **Host setup** — Install Mistral Vibe and ensure `vibe-acp` is on `PATH`; a missing binary fails the run with an install hint. Authenticate via `vibe --setup`, the OS keyring, `~/.vibe/.env`, or `MISTRAL_API_KEY` in the environment at spawn. Credentials are never logged.
- **Skills** — Vibe receives Pi's global `settings.json.skills` directories via `VIBE_SKILL_PATHS`, which overrides TOML `skill_paths`. An explicit environment value wins. Lists with filters or wildcards are not forwarded. Vibe scans immediate `<name>/SKILL.md` children only. Roots containing such files that Pi skips are omitted. Vibe discovers project skills independently.
- **Discovery** — At session startup, Pi probes `vibe-acp` in the background. `list_models` and `/subagent-models` show `vibe/<alias>` entries once discovery finishes. If Vibe is absent, discovery is silent. Incomplete installations and other failures produce a warning. Use `/reload` to refresh.
- **Selection** — Use `vibe/<alias>` in a task or slot. ACP validates the alias and effort at launch. Pi `minimal` maps to Vibe `low`. Continuations keep the model and reread slot effort unless explicitly overridden.
- **Approvals** — Pi verifies ask mode after setting it and gates every call Vibe routes for approval. The parent deny list hard-rejects those requests in every mode. Manual opens a dialog; auto uses the parent-side evaluator; yolo auto-allows with `allow_once` when available. Automatic approvals never grant permanent or path-scoped permissions; if neither `allow_once` nor a non-permanent, unscoped `allow_always` is offered, Pi opens a dialog. Calls matching your Vibe allowlists in `~/.vibe` may run without a parent dialog or deny-list check; ACP v1 cannot disable those allowlists. Before launch, Pi pins the `pi-supervisor` MCP tool `request_human_review` to `permission = "always"` via Vibe's environment config layer (`VIBE_TOOLS__PI-SUPERVISOR_*__PERMISSION`), which outranks user and project TOML, so escalation calls are never gated. The child can escalate its most recent rejected call via `request_human_review`; the parent dialog shows the rejected tool, the rejection reason, the call input, and the justification. Human approval permits one exact retry without another dialog. The `pi-supervisor` MCP server is declared via a `VIBE_MCP_SERVERS` env var (not `session/new` params, which would land in Vibe's overrides layer and reset the timeout) with `tool_timeout_sec` set to a year. Note MCP tools only run inside `run_typescript`, whose program budget is hardcoded to 60s in vibe 3.1.4, so an escalation call still dies at 60s even though pi's side has no deadline: a mirrored timer then dismisses the dialog, marks the run "escalation timed out", and records no grant. An approval given within the budget still records the one-time grant — it survives the end of the turn, but by design not a parent `/reload` (grants are in-memory; persisting them would duplicate tool-call payloads in the session state, which is deliberately avoided), so after `subagent_continue` the exact retry is allowed without a new dialog unless the parent reloaded in between, in which case the call is asked again. Repeat escalations for the same exact call share one dialog. The vibe supervision prompt tells the agent to end its turn when the escalation call times out instead of retrying in-turn; after continuation it retries the exact call and is asked again. Resuming is supervisor-controlled by design — an approval never auto-resumes the run.
- **Stats** — Approval decisions for vibe-backend subagents are emitted to the parent's `auto-approve:record-stat` channel and counted in the parent's `/auto stats`: evaluator allows, soft rejections, and failures, Jev chat fallbacks, escalations, and human approvals/denials. Deny-list blocks, yolo-mode grants, and cached one-shot/always grants are not counted (same as pi-backend subagents).
- **Sessions** — One `vibe-acp` process per run. The Vibe session ID persists in the subagents state entry, so after `/reload` a `subagent_continue` spawns a fresh process and resumes via `session/load`. Cancel sends `session/cancel` and answers pending permission requests `cancelled`. Prompts are prefixed `Task: ` to avoid Vibe slash-command interception. Pi advertises no fs/terminal client capabilities, so Vibe uses its own tools in the session cwd; a cwd outside the parent's directory tree still requires user approval before spawn.
- **Recovery** — Failed or cancelled Vibe runs with a saved session ID can be continued explicitly unless the failure was a protocol or approval-policy error. Loading may restart unfinished work, including tools allowed by Vibe's own allowlists. Pi cancels permission requests during load and verifies ask mode before sending the new instruction. Check for side effects before asking the child to repeat work. Pi never resends the failed prompt automatically.
- **Troubleshooting** — "Incompatible ACP protocol version": update `vibe-acp`. Auth errors (codes `-32000` and `-31002`): run `vibe --setup` or set `MISTRAL_API_KEY`. "Session not found" on resume: the Vibe session had no persisted turns. Vibe 3.1.4 and 3.2.0 report stream failures as a generic ACP error without structured provider details; Pi shows `vibe-acp request failed` rather than relaying raw upstream text. Check Vibe's local logs for provider diagnostics.
