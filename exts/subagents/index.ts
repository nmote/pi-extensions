import { BASH_STATUS_KEY, SUBAGENTS_STATUS_KEY } from "../shared/footer-status.ts";
import { registerBashTools } from "../background-bash/tools.ts";
import { realpathSync, writeSync } from "node:fs";
import {
	type AgentToolResult,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	type ExtensionContext,
	getMarkdownTheme,
	type Theme,
	type ToolRenderResultOptions,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container, Key, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	AUTO_APPROVE_STATE_CHANNEL,
	AUTO_APPROVE_STAT_CHANNEL,
	AUTO_APPROVE_TASK_CHANNEL,
	FAST_MODE_STATE_CHANNEL,
	SUBAGENT_TASK_COMMAND,
	SUBAGENT_HANDSHAKE_COMMAND,
	SUBAGENT_PROTOCOL_ENV,
	SUBAGENT_PROTOCOL_VERSION,
	protocolAck,
	protocolMismatch,
	taskPolicyAck,
	SUBAGENT_RUN_ID_ENV,
	SUBAGENT_TOKEN_ENV,
} from "../shared/subagent-protocol.ts";
import { requestApprovalDialog, requestGuidance } from "../shared/approval-guidance.ts";
import { SearchablePicker } from "../shared/searchable-picker.ts";
import { invalidateVibeAliases, probeVibeAliases, type VibeInvocation } from "./vibe.ts";
import { evaluateVibeCall } from "./vibe-policy.ts";
import {
	discoverNamedAgents,
	type DispatchDefaults,
	formatNamedAgentCatalog,
	resolveSubagentTask,
	type SubagentTaskInput,
} from "./agents.ts";
import { SubagentCoordinator } from "./coordinator.ts";
import { registerOutcomeRenderer } from "./outcome.ts";
import { renderReceipt } from "./receipt.ts";
import { SubagentWidget } from "./widget.ts";
import { SubagentManager, type SubagentSnapshot } from "./manager.ts";
import { resolvePiInvocation } from "./rpc.ts";
import { upgradeSubagentSnapshot } from "./state.ts";
import {
	clearSubagentModel,
	clearVibeModel,
	saveVibeModel,
	describeSubagentModelPolicy,
	formatModelRef,
	isThinkingLevel,
	loadSubagentModels,
	saveSubagentEffort,
	THINKING_LEVELS,
	pickSubagentModel,
	type SubagentModelsConfig,
} from "./model-config.ts";
import { formatSpawnCall } from "./purpose.ts";
import {
	formatActivity,
	formatExpandedMetadata,
	formatResultHeading,
	formatRunStatus,
	progressText,
} from "./status.ts";

interface SubagentDetails {
	operation: "spawn" | "continue" | "status" | "cancel";
	results: SubagentSnapshot[];
}

interface SubagentHistory {
	ctx: ExtensionContext;
	manager: SubagentManager;
	coordinator: SubagentCoordinator;
	widget?: SubagentWidget;
	stopping?: Promise<void>;
}

const MAX_PARALLEL_TASKS = 8;

const TaskFields = {
	task: Type.String({ minLength: 1, description: "Specific task to delegate" }),
	agent: Type.Optional(Type.String({ description: "Named agent to use; omit for a general subagent" })),
	backend: Type.Optional(Type.Union([Type.Literal("pi"), Type.Literal("vibe")], { description: "Pi (default) or Mistral Vibe via vibe-acp" })),
	slot: Type.Optional(Type.Union([Type.Literal("routine"), Type.Literal("complex")], { description: "Use saved preferences for this slot" })),
	cwd: Type.Optional(Type.String({ description: "Working directory; relative paths resolve from the parent cwd; paths outside its directory tree require user approval" })),
	model: Type.Optional(Type.String({ description: "Model as provider/id or an unambiguous model pattern" })),
	thinkingLevel: Type.Optional(Type.Enum(THINKING_LEVELS, { type: "string", description: "Subagent thinking level" })),
};

const TaskItem = Type.Object(TaskFields);
const SpawnParams = Type.Object({
	task: Type.Optional(TaskFields.task),
	agent: TaskFields.agent,
	backend: TaskFields.backend,
	slot: TaskFields.slot,
	cwd: TaskFields.cwd,
	model: TaskFields.model,
	thinkingLevel: TaskFields.thinkingLevel,
	tasks: Type.Optional(
		Type.Array(TaskItem, {
			minItems: 1,
			maxItems: MAX_PARALLEL_TASKS,
			description: `Tasks to run concurrently (maximum ${MAX_PARALLEL_TASKS})`,
		}),
	),
});

function truncateOutput(output: string): string {
	const result = truncateHead(output, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
	if (!result.truncated) return result.content;
	return `${result.content}\n\n[Subagent output truncated to ${DEFAULT_MAX_LINES} lines / ${DEFAULT_MAX_BYTES} bytes.]`;
}

function formatResult(result: SubagentSnapshot): string {
	const total = result.totalUsage ?? result.usage;
	const heading = `${formatResultHeading(result)}\n\nUsage: ${result.usage.totalTokens} tokens this task; ${total.totalTokens} tokens / $${total.cost.total.toFixed(3)} lifetime.`;
	switch (result.status) {
		case "idle":
			return `${heading}\n\n${truncateOutput(result.output || "(no output)")}\n\nUse subagent_continue with id ${result.id} for related work, or subagent_cancel to end it.`;
		case "completed":
			return `${heading}\n\n${truncateOutput(result.output || "(no output)")}`;
		case "cancelled":
		case "failed": {
			const recovery = result.recoverable ? `\n\nContext saved. Use subagent_continue with id ${result.id} after considering the error; no automatic retry.` : "";
			const warning = result.recoverable && result.backend === "vibe"
				? " Vibe may resume unfinished work during session load. Check for side effects before asking it to repeat work." : "";
			return `${heading}\n\n${result.error || "Unknown failure"}${recovery}${warning}${result.sessionFile ? `\n\nSession: ${result.sessionFile}` : ""}`;
		}
		default:
			return `${heading}\n\n${formatExpandedMetadata(result)}`;
	}
}

function formatResults(results: SubagentSnapshot[]): string {
	if (results.length === 0) return "No subagents.";
	return results.map(formatResult).join("\n\n---\n\n");
}

function formatExpandedResult(result: SubagentSnapshot): string {
	const metadata = formatExpandedMetadata(result);
	const activity = formatActivity(result) || "(no activity yet)";
	let outcome = "";
	if (result.status === "idle" || result.status === "completed") outcome = `#### Output\n\n${truncateOutput(result.output || "(no output)")}`;
	else if (result.error) outcome = `#### Error\n\n${result.error}`;
	return `### ${result.agent} (${result.id}) — ${result.status}\n\n${metadata}\n\n#### Recent activity\n\n\`\`\`text\n${activity}\n\`\`\`${outcome ? `\n\n${outcome}` : ""}`;
}

function renderSubagentResult(
	result: AgentToolResult<SubagentDetails>,
	{ expanded }: ToolRenderResultOptions,
	theme: Theme,
	{ cwd: parentCwd }: { cwd: string },
): Component {
	const details = result.details;
	if (!details) return new Text(result.content[0]?.type === "text" ? result.content[0].text : "", 0, 0);
	const results = details.results.map(upgradeSubagentSnapshot);
	const { operation } = details;
	if (!expanded) {
		try {
			parentCwd = realpathSync(parentCwd);
		} catch {
			// Historical working directories may be unavailable.
		}
	}
	// Preserve final results embedded in historical synchronous tool calls.
	if ((operation === "spawn" || operation === "continue") && results.every((item) => item.status === "running" || item.status === "starting")) {
		return renderReceipt(operation, results, expanded, theme, parentCwd);
	}
	if (!expanded) {
		const text = results.map((item) => formatRunStatus(item) + (item.cwd !== parentCwd ? theme.fg("dim", `\n  cwd: ${item.cwd}`) : "")).join("\n");
		return new Text(text, 0, 0);
	}
	const container = new Container();
	container.addChild(new Text(theme.fg("toolTitle", theme.bold(`subagents · ${progressText(results)}`)), 0, 0));
	container.addChild(new Spacer(1));
	container.addChild(new Markdown(results.map(formatExpandedResult).join("\n\n---\n\n") || "No subagents.", 0, 0, getMarkdownTheme()));
	return container;
}

function formatStatusResults(results: SubagentSnapshot[]): string {
	if (results.length === 0) return "No subagents.";
	return results
		.map((result) => {
			const formattedActivity = formatActivity(result);
			const activity = formattedActivity
				? formattedActivity.split("\n").slice(-10).map((line) => `  ${line}`).join("\n")
				: "";
			const details = [formatRunStatus(result), `  cwd: ${result.cwd}`];
			if (result.sessionFile) details.push(`  session: ${result.sessionFile}`);
			if (activity) details.push(activity);
			return details.join("\n");
		})
		.join("\n\n");
}

function subagentResult(operation: SubagentDetails["operation"], results: SubagentSnapshot[]) {
	const text = operation === "spawn" || operation === "continue"
		? `Accepted for background execution; outcomes arrive automatically.\n${results.map(({ id, taskNumber, status }) => `- ${id} · task ${taskNumber} (${status})`).join("\n")}`
		: formatResults(results);
	return { content: [{ type: "text" as const, text }], details: { operation, results } satisfies SubagentDetails };
}

function getAutoApproveMode(pi: ExtensionAPI): string {
	let mode: string | undefined;
	pi.events.emit(AUTO_APPROVE_STATE_CHANNEL, {
		respond: (state: { mode?: unknown }) => {
			if (state.mode === "manual" || state.mode === "auto" || state.mode === "yolo") mode = state.mode;
		},
	});
	return mode ?? "manual";
}

function getFastMode(pi: ExtensionAPI): boolean {
	let enabled = false;
	pi.events.emit(FAST_MODE_STATE_CHANNEL, {
		respond: (state: { enabled: boolean }) => {
			if (typeof state?.enabled === "boolean") enabled = state.enabled;
		},
	});
	return enabled;
}

function registerChildLifecycle(pi: ExtensionAPI, token: string): void {
	pi.on("cache_warming_decision", () => ({ action: "stop" }));
	pi.on("session_start", (_event, ctx) => {
		const parent = process.env[SUBAGENT_PROTOCOL_ENV];
		if (parent === String(SUBAGENT_PROTOCOL_VERSION)) return;
		const message = protocolMismatch(parent, String(SUBAGENT_PROTOCOL_VERSION));
		ctx.ui.notify(message, "error");
		// Legacy parents preserve stderr only on unsuccessful process exit.
		writeSync(2, `${message}\n`);
		process.exit(1);
	});
	pi.registerCommand(SUBAGENT_HANDSHAKE_COMMAND, {
		description: "Internal managed-subagent protocol handshake",
		handler: async (args, ctx) => {
			const [providedToken, parent, extra] = args.trim().split(/\s+/);
			if (ctx.mode !== "rpc" || providedToken !== token || extra) throw new Error("Invalid subagent handshake");
			if (parent !== String(SUBAGENT_PROTOCOL_VERSION)) {
				throw new Error(protocolMismatch(parent, String(SUBAGENT_PROTOCOL_VERSION)));
			}
			ctx.ui.notify(protocolAck(token, String(SUBAGENT_PROTOCOL_VERSION)), "info");
		},
	});
	pi.registerCommand(SUBAGENT_TASK_COMMAND, {
		description: "Internal managed-subagent task policy update",
		handler: async (args, ctx) => {
			const [providedToken, mode, extra] = args.trim().split(/\s+/);
			if (ctx.mode !== "rpc" || providedToken !== token || extra || !["manual", "auto", "yolo"].includes(mode)) {
				throw new Error("Invalid subagent policy update");
			}
			let applied = false;
			pi.events.emit(AUTO_APPROVE_TASK_CHANNEL, { token, mode, ctx, respond: () => { applied = true; } });
			if (!applied) throw new Error("Subagent approval policy is unavailable");
			ctx.ui.notify(taskPolicyAck(token, mode), "info");
		},
	});
}

export default function subagents(pi: ExtensionAPI): void {
	registerSubagents(pi);
}

export function registerSubagents(pi: ExtensionAPI, vibeProbeInvocation?: VibeInvocation): void {
	const childRunId = process.env[SUBAGENT_RUN_ID_ENV];
	const childToken = process.env[SUBAGENT_TOKEN_ENV];
	if (childRunId && childToken) {
		registerChildLifecycle(pi, childToken);
		return;
	}

	registerOutcomeRenderer(pi);
	const invocation = resolvePiInvocation();
	const discovery = discoverNamedAgents();
	const namedAgents = discovery.agents;
	let catalogListed = false;
	let catalogAvailable = false;
	let history: SubagentHistory | undefined;
	let closing = false;
	let parkedWake: ReturnType<typeof setImmediate> | undefined;
	let activeBashJobs = 0;

	function refreshBashStatus(ctx: ExtensionContext, active: number): void {
		if (!ctx.hasUI || active === activeBashJobs) return;
		activeBashJobs = active;
		ctx.ui.setStatus(BASH_STATUS_KEY, active ? ctx.ui.theme.fg("dim", `[bash: ${active} running]`) : undefined);
	}

	function refreshStatus(ctx: ExtensionContext, active: number, snapshots: SubagentSnapshot[]): void {
		if (!ctx.hasUI) return;
		const idle = snapshots.filter((snapshot) => snapshot.status === "idle").length;
		ctx.ui.setStatus(SUBAGENTS_STATUS_KEY,
			active || idle ? ctx.ui.theme.fg("dim", `[subagents: ${active} active · ${idle} idle]`) : undefined);
	}

	function openHistory(ctx: ExtensionContext): SubagentHistory {
		const manager: SubagentManager = new SubagentManager({
			invocation,
			getFastMode: () => getFastMode(pi),
			onAutoApproveStat: (stat) => pi.events.emit(AUTO_APPROVE_STAT_CHANNEL, { stat }),
			onStat: (stat) => pi.events.emit(AUTO_APPROVE_STAT_CHANNEL, { stat }),
			onGuidanceRequest: (request, ctx) => requestGuidance(pi, ctx, request),
			onApprovalRequest: (ctx, title, choices) => requestApprovalDialog(pi, ctx, title, choices),
			onEvaluateCall: (ctx, tool, rawInput) => evaluateVibeCall(pi, ctx, tool, rawInput, ctx.cwd),
			onActivity: () => widget?.update(),
			onTaskStart: (snapshot, toolCallId) => coordinator.onTaskStart(snapshot, toolCallId),
			onTaskEnd: (snapshot, delta) => coordinator.onTaskEnd(snapshot, delta),
			onStateChange: (runs) => {
				coordinator.onStateChange(runs);
				if (history && history.manager === manager && !history.stopping) {
					widget?.update();
					refreshStatus(ctx, manager.activeCount(), runs.map((run) => run.snapshot));
				}
			},
		});
		const coordinator = new SubagentCoordinator(pi, ctx, manager, () => {
			if (history?.manager !== manager || history.stopping) return;
			widget?.update();
			refreshBashStatus(ctx, coordinator.jobs.activeCount());
		});
		const widget = ctx.mode === "tui" ? new SubagentWidget(ctx, manager, coordinator.jobs) : undefined;
		const next = { ctx, manager, coordinator, widget };
		history = next;
		coordinator.restore();
		refreshStatus(ctx, manager.activeCount(), manager.status());
		return next;
	}

	function requireHistory(ctx: ExtensionContext): SubagentHistory {
		if (closing || history?.stopping || (!history && !ctx.isIdle())) throw new Error("Subagent history is closing");
		return history ?? openHistory(ctx);
	}

	async function stopHistory(): Promise<void> {
		if (parkedWake) clearImmediate(parkedWake);
		parkedWake = undefined;
		const current = history;
		if (!current) return;
		if (current.stopping) return current.stopping;
		current.widget?.dispose();
		current.coordinator.beforeShutdown();
		current.stopping = Promise.allSettled([current.manager.shutdown(), current.coordinator.jobs.shutdown()]).then((results) => {
			const failure = results.find((result) => result.status === "rejected");
			if (failure) throw failure.reason;
		}).finally(() => {
			try { current.coordinator.afterShutdown(); }
			finally {
				if (history === current) history = undefined;
				refreshBashStatus(current.ctx, 0);
				refreshStatus(current.ctx, 0, []);
			}
		});
		await current.stopping;
	}

	async function parkHistory(ctx: ExtensionContext): Promise<void> {
		await stopHistory();
		const leaf = ctx.sessionManager.getBranch().at(-1);
		// A veto has no completion event. Reopen on the old leaf if idle, or on the next interaction.
		parkedWake = setImmediate(() => {
			parkedWake = undefined;
			if (!closing && !history && ctx.isIdle() && ctx.sessionManager.getBranch().at(-1) === leaf) openHistory(ctx);
		});
	}

	pi.on("session_start", (_event, ctx) => {
		closing = false;
		catalogListed = catalogAvailable = false;
		openHistory(ctx);
	});
	pi.on("session_before_tree", (_event, ctx) => parkHistory(ctx));
	pi.on("session_before_switch", (_event, ctx) => parkHistory(ctx));
	pi.on("session_before_fork", (_event, ctx) => parkHistory(ctx));
	pi.on("session_tree", (_event, ctx) => {
		if (parkedWake) clearImmediate(parkedWake);
		parkedWake = undefined;
		if (!closing && !history) {
			catalogListed = catalogAvailable = false;
			openHistory(ctx);
		}
	});
	pi.on("session_shutdown", async () => {
		closing = true;
		await stopHistory();
	});
	pi.on("turn_start", (_event, ctx) => {
		// The catalog must be read before dispatching named tasks, not in the same tool batch.
		catalogAvailable = catalogListed;
		if (!closing && !history) openHistory(ctx);
	});
	pi.on("turn_end", (event, ctx) => history?.coordinator.turnEnd(event, ctx));
	pi.on("agent_before_settle", (event, ctx) => history?.coordinator.beforeSettle(event, ctx));
	pi.on("agent_settled", async (event, ctx) => {
		const current = history;
		if (!current) return;
		current.coordinator.settled(event, ctx);
		if (event.aborted && !current.stopping) {
			await Promise.all([current.manager.cancelActive(), current.coordinator.jobs.cancel()]);
		}
	});
	pi.on("message_end", (event, ctx) => history?.coordinator.messageEnd(event, ctx));

	registerBashTools(pi, (ctx) => requireHistory(ctx).coordinator.jobs);

	pi.registerTool({
		name: "list_subagents",
		label: "List Subagents",
		description: "List every discovered named subagent with its full frontmatter description and any discovery errors. Read-only; no model call.",
		promptSnippet: "List named subagents and their selection guidance on demand",
		parameters: Type.Object({}),
		async execute() {
			catalogListed = true;
			return { content: [{ type: "text", text: formatNamedAgentCatalog(discovery) }], details: {} };
		},
	});

	function registerSubagentTool(config: SubagentModelsConfig): void {
		const policy = describeSubagentModelPolicy(config);
		pi.registerTool({
			name: "subagent",
			label: "Subagent",
			description: `Delegate one task or a concurrent batch to supervised agents: backend 'pi' (default) or 'vibe' for Mistral Vibe via vibe-acp. Returns accepted IDs, task numbers and statuses without waiting for execution; final results and failures arrive automatically. Call list_subagents before selecting a named agent; general delegation needs no lookup. Each task may select its cwd, thinking level, and routine or complex slot. Only Pi accepts a per-call model; Vibe uses /vibe-subagent-model. Successful children remain idle with their context. ${policy.text}`,
			promptSnippet: "Delegate substantial, focused work to isolated supervised agents",
			promptGuidelines: [
				"Use subagent only when independent investigation has clear value over startup and context-transfer cost. Work directly on trivial, mechanical, narrowly scoped, or directly verifiable tasks.",
				"Before using subagent for review, inspect the change, identify a concrete risk, and select only specialties that match it. Treat delegation as one checkpoint per logical change.",
				"Call list_subagents before setting subagent.agent or any subagent.tasks[].agent; use the returned descriptions to choose a named agent. General subagents do not need this lookup.",
				"Do not use subagent to repeat a review unless later work materially changes the behavior or risk reviewed. Scope each task to the concrete question and relevant files or functions.",
				"Reuse an idle, failed, or cancelled subagent with a usable saved session via subagent_continue so it retains context; consider the interruption before retrying. Use subagent_cancel to end it when finished.",
				"Acceptance is not success. Results, failures and blocking questions arrive automatically; do not poll or wait with a tool.",
				"When a subagent reports a blocking question, answer from context if possible; otherwise ask the user. Pass the answer and next step via subagent_continue.",
				"Subagent runs outside the parent's working directory tree require direct user approval.",
				"Keep delegated files reserved until the task finishes or is cancelled. Only parallelize writes in the same worktree if ownership is partitioned.",
				...policy.guidelines,
			],
			parameters: SpawnParams,
			async execute(toolCallId, params, signal, _onUpdate, ctx) {
				const hasSingle = typeof params.task === "string";
				const hasBatch = Array.isArray(params.tasks) && params.tasks.length > 0;
				if (Number(hasSingle) + Number(hasBatch) !== 1) {
					throw new Error("Provide exactly one task or one non-empty tasks array");
				}

				const defaults: DispatchDefaults = {
					cwd: ctx.cwd,
					model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
					thinkingLevel: ctx.thinkingLevel,
					autoApproveMode: getAutoApproveMode(pi),
				};
				const inputs: SubagentTaskInput[] = hasBatch
					? params.tasks!
					: [
							{
								task: params.task!,
								agent: params.agent,
								backend: params.backend,
								slot: params.slot,
								cwd: params.cwd,
								model: params.model,
								thinkingLevel: params.thinkingLevel,
							},
						];
				if (!catalogAvailable && inputs.some((input) => input.agent)) {
					throw new Error("Call list_subagents and read its result before delegating to a named subagent");
				}
				const config = loadSubagentModels();
				const tasks = inputs.map((input) => resolveSubagentTask(input, defaults, namedAgents, config));
				return subagentResult("spawn", await requireHistory(ctx).manager.dispatch(tasks, ctx.cwd, ctx, signal, toolCallId));
			},
			renderCall(args, theme) {
				return new Text(
					formatSpawnCall(args, {
						title: (text) => theme.fg("toolTitle", theme.bold(text)),
						accent: (text) => theme.fg("accent", text),
						muted: (text) => theme.fg("muted", text),
					}),
					0,
					0,
				);
			},
			renderResult: renderSubagentResult,
		});
	}
	registerSubagentTool(loadSubagentModels());

	pi.registerTool({
		name: "subagent_continue",
		label: "Continue Subagent",
		description: "Give an idle, failed, or cancelled subagent with a usable saved session a related task or an answer to a blocking question. Returns acceptance immediately; the outcome arrives automatically. Keeps its agent, cwd and context, with the parent's current approval mode. Pi retains its model, thinking level, and tools with current guidance and Fast preference; Vibe rereads saved preferences. Loading a Vibe session may resume unfinished work; check for side effects before retrying. Protocol/approval-policy failures and missing sessions cannot be recovered.",
		parameters: Type.Object({
			id: Type.String({ minLength: 1, description: "Idle, failed, or cancelled subagent ID with a usable saved session" }),
			task: Type.String({ minLength: 1, description: "Follow-up task or answer and next step" }),
		}),
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			const { manager } = requireHistory(ctx);
			const result = await manager.dispatchContinue(params.id, params.task, () => getAutoApproveMode(pi), ctx, signal, toolCallId);
			return subagentResult("continue", [result]);
		},
		renderResult: renderSubagentResult,
	});

	pi.registerTool({
		name: "subagent_status",
		label: "Subagent Status",
		description: "Take an immediate snapshot of progress, latest outcome, and task and lifetime usage in the current history. Outcomes arrive automatically; do not poll.",
		parameters: Type.Object({ id: Type.Optional(Type.String({ description: "Run ID; omit to list all" })) }),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			return subagentResult("status", requireHistory(ctx).manager.status(params.id));
		},
		renderResult: renderSubagentResult,
	});

	pi.registerTool({
		name: "subagent_cancel",
		label: "Cancel Subagent",
		description: "Cancel one subagent and wait for cleanup. Omit id to cancel all active or retained idle children. Cancellation does not undo completed edits; explicit recovery is possible when a usable session was saved.",
		parameters: Type.Object({ id: Type.Optional(Type.String({ description: "Subagent ID; omit to cancel all" })) }),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			return subagentResult("cancel", await requireHistory(ctx).manager.cancel(params.id));
		},
	});

	pi.registerShortcut(Key.ctrlAlt("s"), {
		description: "Toggle compact or expanded live job status",
		handler: async () => { history?.widget?.toggle(); },
	});
	pi.registerCommand("subagents", {
		description: "Show status, inspect active tasks with /subagents live, or /subagents cancel <id|all>",
		handler: async (args, ctx) => {
			const { manager, widget } = requireHistory(ctx);
			const [action, id] = (args ?? "").trim().split(/\s+/, 2);
			if (action === "live" && widget) return widget.inspect();
			if (action === "cancel") {
				const results = await manager.cancel(id && id !== "all" ? id : undefined);
				ctx.ui.notify(formatStatusResults(results), "info");
				return;
			}
			const diagnostics = discovery.errors.length ? `\n\nNamed agent errors:\n${discovery.errors.join("\n")}` : "";
			ctx.ui.notify(`${formatStatusResults(manager.status())}${diagnostics}`, discovery.errors.length ? "warning" : "info");
		},
	});

	pi.registerCommand("jobs", {
		description: "Inspect background jobs or cancel active work with /jobs cancel <id|all>",
		handler: async (args, ctx) => {
			const { coordinator: { jobs }, manager, widget } = requireHistory(ctx);
			const [action, id, extra] = args.trim().split(/\s+/);
			if (!action) {
				if (widget) return widget.inspect();
				ctx.ui.notify("The jobs inspector requires interactive mode.", "info");
				return;
			}
			if (action !== "cancel" || !id || extra) {
				ctx.ui.notify("usage: /jobs [cancel <id|all>]", "error");
				return;
			}
			if (id === "all") await Promise.all([manager.cancelActive(), jobs.cancel()]);
			else if (manager.activeSnapshots().some((run) => run.id === id)) await manager.cancel(id);
			else if (jobs.status().some((job) => job.id === id && job.status === "running")) await jobs.cancel(id);
			else return ctx.ui.notify(`No active job: ${id}`, "warning");
			ctx.ui.notify(id === "all" ? "Stopped active jobs." : `Stopped ${id}.`, "info");
		},
	});

	pi.registerCommand("subagent-models", {
		description: "Show or set preferred subagent models and effort for routine and complex tasks",
		handler: async (args, ctx) => {
			const [slotRaw, action, level, ...extra] = (args ?? "").trim().split(/\s+/);
			const usage = "usage: /subagent-models [routine|complex [clear|effort <level|clear>]]";
			if (!slotRaw) {
				const config = loadSubagentModels();
				const routine = config.routine ? formatModelRef(config.routine) : "not set (session model)";
				const complex = config.complex ? formatModelRef(config.complex) : "not set (session model)";
				ctx.ui.notify(
					[
						`Routine subagent model: ${routine}`,
						`Complex subagent model: ${complex}`,
						"Use /subagent-models <tier> to pick a model, <tier> clear to unset, or <tier> effort <level|clear> to set or clear effort.",
					].join("\n"),
					"info",
				);
				return;
			}
			if ((slotRaw !== "routine" && slotRaw !== "complex") || extra.length > 0 || (action !== "effort" && level !== undefined)) {
				ctx.ui.notify(usage, "error");
				return;
			}
			const slot = slotRaw;
			if (action === "effort") {
				if (level !== "clear" && !isThinkingLevel(level)) {
					ctx.ui.notify(`${usage}\nLevels: ${THINKING_LEVELS.join(", ")}`, "error");
					return;
				}
				if (!loadSubagentModels()[slot]) {
					ctx.ui.notify(`Set a model for ${slot} before setting effort`, "error");
					return;
				}
				saveSubagentEffort(slot, level === "clear" ? undefined : level);
				registerSubagentTool(loadSubagentModels());
				ctx.ui.notify(`subagent-models: ${slot} effort ${level === "clear" ? "cleared" : `set to ${level}`}`, "info");
				return;
			}
			if (action === "clear") {
				clearSubagentModel(slot);
				registerSubagentTool(loadSubagentModels());
				ctx.ui.notify(`subagent-models: ${slot} model cleared`, "info");
				return;
			}
			if (action !== undefined) {
				ctx.ui.notify(usage, "error");
				return;
			}
			const model = await pickSubagentModel(ctx, slot);
			if (!model) return;
			registerSubagentTool(loadSubagentModels());
			ctx.ui.notify(`subagent-models: ${slot} set to ${model.provider}/${model.id}`, "info");
		},
	});

	pi.registerCommand("vibe-subagent-model", {
		description: "Show, set, or clear the vibe-acp model alias: /vibe-subagent-model [pick|clear]",
		handler: async (args, ctx) => {
			const action = args.trim();
			if (!action) {
				ctx.ui.notify(`Vibe subagent model: ${loadSubagentModels().vibeModel ?? "unset"}. Use /vibe-subagent-model pick to set it.`, "info");
				return;
			}
			if (action === "clear") {
				clearVibeModel();
				invalidateVibeAliases();
				registerSubagentTool(loadSubagentModels());
				ctx.ui.notify("Vibe subagent model cleared", "info");
				return;
			}
			if (action !== "pick") {
				ctx.ui.notify("usage: /vibe-subagent-model [pick|clear]", "error");
				return;
			}
			try {
				const aliases = await probeVibeAliases(ctx.cwd, vibeProbeInvocation);
				const title = "Pick the Vibe subagent model";
				const alias = ctx.mode === "tui" && typeof ctx.ui.custom === "function"
					? await ctx.ui.custom<string | undefined>((_tui, theme, _keys, done) => new SearchablePicker(theme, title, aliases, {
						searchText: (item) => item,
						renderItem: (_theme, item) => item,
						emptyMessage: "No matching Vibe model aliases",
					}, done, () => done(undefined), ctx.signal))
					: await ctx.ui.select(title, aliases, { signal: ctx.signal });
				if (!alias || !aliases.includes(alias) || ctx.signal?.aborted) return;
				saveVibeModel(alias);
				invalidateVibeAliases();
				registerSubagentTool(loadSubagentModels());
				ctx.ui.notify(`Vibe subagent model set to ${alias}`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : "Could not configure the Vibe subagent model", "error");
			}
		},
	});

}
