import { assertWorkerPolicy, childTools } from "../auto-approve/worker.ts";
import { registerMessage, type Steer } from "../shared/message.ts";
import { workerId } from "../backlog/task.ts";
import { BACKGROUND_GUIDANCE, STATUS_GUIDANCE, SUBAGENT_GUIDANCE } from "../shared/background-delivery.ts";
import { createBestEffortUsageReporter, UsageLifecycle } from "../shared/background-usage.ts";
import { BASH_STATUS_KEY, SUBAGENTS_STATUS_KEY } from "../shared/footer-status.ts";
import { registerBashTools } from "./bash/tools.ts";
import { supervisor, type Supervisor } from "../sandbox/access.ts";
import { registerFileTools } from "../sandbox/files.ts";
import { registerChildBash } from "../sandbox/child-bash.ts";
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
import { type Component, Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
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
import { sessionOrigin } from "../backlog/protection.ts";
import { requestApprovalDialog, requestGuidance } from "../shared/approval-guidance.ts";
import { VIBE_MODELS_CHANNEL } from "../shared/vibe-models.ts";
import { probeVibeAliases, type VibeInvocation } from "./subagents/vibe.ts";
import { evaluateVibeCall } from "./subagents/vibe-policy.ts";
import {
	type DispatchDefaults,
	resolveSubagentTask,
	type SubagentTaskInput,
} from "./subagents/agents.ts";
import { SubagentCoordinator } from "./coordinator.ts";
import { registerOutcomeRenderer } from "./subagents/outcome.ts";
import { renderReceipt } from "./subagents/receipt.ts";
import { BackgroundTaskWidget, type CompactTask, JOBS_SHORTCUT } from "./widget.ts";
import { completeWord, type Choice } from "../shared/completions.ts";
import { commandPreview } from "./bash/render.ts";
import { canCancel, SubagentManager, type SubagentSnapshot } from "./subagents/manager.ts";
import { resolvePiInvocation } from "./subagents/rpc.ts";
import { upgradeSubagentSnapshot } from "./subagents/state.ts";
import {
	clearSubagentModel,
	describeSubagentModelPolicy,
	formatModelRef,
	isThinkingLevel,
	loadSubagentModels,
	saveSubagentEffort,
	SLOT_GUIDANCE,
	THINKING_LEVELS,
	pickSubagentModel,
	type SubagentModelsConfig,
} from "./subagents/model-config.ts";
import { formatSpawnCall } from "./subagents/purpose.ts";
import {
	formatActivity,
	formatExpandedMetadata,
	formatResultHeading,
	formatRunStatus,
	formatStatusList,
	progressText,
} from "./subagents/status.ts";

interface SubagentDetails {
	operation: "spawn" | "continue" | "status" | "cancel";
	results: SubagentSnapshot[];
}

interface SubagentHistory {
	ctx: ExtensionContext;
	manager: SubagentManager;
	coordinator: SubagentCoordinator;
	widget?: BackgroundTaskWidget;
	stopping?: Promise<void>;
}

const MAX_PARALLEL_TASKS = 8;

const TaskFields = {
	task: Type.String({ minLength: 1, description: "Specific task to delegate" }),
	slot: Type.Optional(Type.Union([Type.Literal("execution"), Type.Literal("judgment")], { description: "Execution for verifiable work with clear criteria; judgment for ambiguity, risks, or tradeoffs" })),
	cwd: Type.Optional(Type.String({ description: "Working directory; relative paths resolve from the parent cwd; paths outside its directory tree require user approval" })),
	model: Type.Optional(Type.String({ description: "Provider/id, unambiguous model pattern, or 'inherit' for the session model" })),
	thinkingLevel: Type.Optional(Type.Enum(THINKING_LEVELS, { type: "string", description: "Subagent thinking level" })),
};

const TaskItem = Type.Object(TaskFields);
const SpawnParams = Type.Object({
	...TaskFields,
	task: Type.Optional(TaskFields.task),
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
	return `### ${result.id} — ${result.status}\n\n${metadata}\n\n#### Recent activity\n\n\`\`\`text\n${activity}\n\`\`\`${outcome ? `\n\n${outcome}` : ""}`;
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

function subagentResult(operation: SubagentDetails["operation"], results: SubagentSnapshot[], format = formatResults) {
	const text = operation === "spawn" || operation === "continue"
		? `Accepted for background execution. ${BACKGROUND_GUIDANCE}\n${results.map(({ id, taskNumber, status }) => `- ${id} · task ${taskNumber} (${status})`).join("\n")}`
		: format(results);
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
			if (workerId()) {
				assertWorkerPolicy(pi);
				if (process.env.BAKERY_MODE !== "task" || realpathSync(ctx.cwd) !== process.env.PWD) throw new Error("Invalid Bakery child workspace");
				pi.setActiveTools(childTools);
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
	// Resolve at invocation time, after all extension factories have loaded.
	const sandbox: Supervisor = {
		snapshot: cwd => supervisor(pi).snapshot(cwd),
		nativePreview: () => supervisor(pi).nativePreview(),
		generation: async () => supervisor(pi).generation(),
		prepare: async (...args) => supervisor(pi).prepare(...args),
	};
	registerFileTools(pi, sandbox);
	registerSubagents(pi, undefined, sandbox);
}

export function registerSubagents(pi: ExtensionAPI, vibeProbeInvocation?: VibeInvocation | null, sandbox?: Supervisor): void {
	const worker = workerId();
	const childRunId = process.env[SUBAGENT_RUN_ID_ENV];
	const childToken = process.env[SUBAGENT_TOKEN_ENV];
	if (childRunId && childToken) {
		if (sandbox) registerChildBash(pi, sandbox);
		registerChildLifecycle(pi, childToken);
		return;
	}

	registerOutcomeRenderer(pi);
	const invocation = resolvePiInvocation();
	let history: SubagentHistory | undefined;
	let closing = false;
	let bakeryWaits: string[] = [];
	let unsubscribeWaiting: (() => void) | undefined;
	let parkedWake: ReturnType<typeof setImmediate> | undefined;
	let activeBashJobs = 0;
	const usageLifecycle = new UsageLifecycle();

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
			origin: sessionOrigin(ctx.cwd),
			invocation, sandbox,
			getFastMode: () => getFastMode(pi),
			onAutoApproveStat: (stat) => pi.events.emit(AUTO_APPROVE_STAT_CHANNEL, { stat }),
			onStat: (stat) => pi.events.emit(AUTO_APPROVE_STAT_CHANNEL, { stat }),
			onGuidanceRequest: (request, ctx) => requestGuidance(pi, ctx, request),
			onApprovalRequest: (ctx, title, choices) => requestApprovalDialog(pi, ctx, title, choices),
			onEvaluateCall: (ctx, tool, rawInput) => evaluateVibeCall(
				pi, ctx, tool, rawInput, ctx.cwd, createBestEffortUsageReporter(pi, ctx, usageLifecycle),
			),
			// RPC samples streaming activity on the widget clock, not per token.
			onActivity: ctx.mode === "tui" ? () => widget?.update() : undefined,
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
		const publish = worker && ctx.mode === "rpc"
			? (tasks: CompactTask[]) => pi.events.emit("background-tasks:snapshot", { ctx, tasks }) : undefined;
		const widget = ctx.mode === "tui" || publish ? new BackgroundTaskWidget(ctx, coordinator, publish) : undefined;
		if (bakeryWaits.length) widget?.setBakeryWaits(bakeryWaits);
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

	const steer: Steer = (ctx, id, text) => requireHistory(ctx).manager.steer(id, text);
	if (!worker) registerMessage(pi, steer);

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

	let aliases: string[] = [];
	const probe = new AbortController();
	pi.on("session_start", (_event, ctx) => {
		usageLifecycle.startSession();
		closing = false;
		if (ctx.mode === "tui") {
			unsubscribeWaiting = pi.events.on("backlog:waiting", (lines) => {
				if (!Array.isArray(lines) || !lines.every(line => typeof line === "string")) return;
				bakeryWaits = lines;
				history?.widget?.setBakeryWaits(lines);
			});
		}
		openHistory(ctx);
		if (worker) pi.events.emit("subagents:steer", steer);
		pi.events.emit("subagents:work-probe", () => history?.coordinator.hasOutstandingWork() ?? false);
		if (worker || vibeProbeInvocation === null) return;
		void probeVibeAliases(ctx.cwd, vibeProbeInvocation, probe.signal, sandbox).then((values) => {
			if (closing || !values.length) return;
			aliases = values;
			pi.events.emit(VIBE_MODELS_CHANNEL, aliases);
		}, (error) => {
			if (!closing) ctx.ui.notify(error.message, "warning");
		});
	});
	pi.on("session_before_tree", (_event, ctx) => {
		usageLifecycle.startNavigation(ctx.sessionManager.getLeafId());
		return parkHistory(ctx);
	});
	pi.on("session_before_switch", (_event, ctx) => {
		usageLifecycle.startNavigation(ctx.sessionManager.getLeafId());
		return parkHistory(ctx);
	});
	pi.on("session_before_fork", (_event, ctx) => {
		usageLifecycle.startNavigation(ctx.sessionManager.getLeafId());
		return parkHistory(ctx);
	});
	pi.on("session_tree", (_event, ctx) => {
		usageLifecycle.completeNavigation();
		if (parkedWake) clearImmediate(parkedWake);
		parkedWake = undefined;
		if (!closing && !history) openHistory(ctx);
	});
	pi.on("session_shutdown", async () => {
		usageLifecycle.shutdown();
		closing = true;
		unsubscribeWaiting?.();
		bakeryWaits = [];
		probe.abort();
		await stopHistory();
	});
	pi.on("turn_start", (_event, ctx) => {
		usageLifecycle.startTurn(ctx.sessionManager);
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

	registerBashTools(pi, (ctx) => requireHistory(ctx).coordinator.jobs, sandbox);

	function registerSubagentTool(config: SubagentModelsConfig): void {
		if (worker) {
			for (const slot of ["execution", "judgment"] as const) if (config[slot]?.provider === "vibe") delete config[slot];
		}
		const policy = describeSubagentModelPolicy(config);
		pi.registerTool({
			name: "subagent",
			label: "Subagent",
			description: `Delegate one task or a concurrent batch to supervised agents. Returns accepted IDs, task numbers and statuses without waiting for execution. ${BACKGROUND_GUIDANCE}${worker ? " Pi models only." : " Use vibe/<alias> for Mistral Vibe."} Successful children remain idle with their context. ${policy.text}`,
			promptSnippet: "Delegate substantial, focused work to isolated supervised agents",
			promptGuidelines: [
				worker ? "Perform required Bakery reviews. Otherwise delegate only when independent investigation justifies the overhead." :
					"Use subagent only when independent investigation has clear value over startup and context-transfer cost. Work directly on trivial, mechanical, narrowly scoped, or directly verifiable tasks.",
				worker ? "For discretionary review, inspect the change first and identify a concrete risk." :
					"Before using subagent for review, inspect the change, identify a concrete risk, and select only skills that match it. Treat delegation as one checkpoint per logical change.",
				"When a skill applies, explicitly instruct the subagent to use it by name in the task.",
				"Do not use subagent to repeat a review unless later work materially changes the behavior or risk reviewed. Scope each task to the concrete question and relevant files or functions.",
				"Use message({to: id, text}) for mid-task clarifications to a running Pi subagent. Steering grants no permissions.",
				"Reuse an idle, failed, or cancelled subagent with a usable saved session via subagent_continue so it retains context; consider the interruption before retrying. Use subagent_cancel to end it when finished.",
				SUBAGENT_GUIDANCE,
				worker ? "Resolve subagent questions from context or escalate through Bakery. Relay answers via subagent_continue." :
					"When a subagent reports a blocking question, answer from context if possible; otherwise ask the user. Pass the answer and next step via subagent_continue.",
				worker ? "Keep subagents in the current working directory tree." : "Subagent runs outside the parent's working directory tree require direct user approval.",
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

				if (hasBatch && (params.slot !== undefined || params.model !== undefined)) {
					throw new Error("Specify slot or model on each task, not on the batch");
				}

				const defaults: DispatchDefaults = {
					cwd: ctx.cwd,
					model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
					thinkingLevel: ctx.thinkingLevel,
					autoApproveMode: getAutoApproveMode(pi),
				};
				const inputs: SubagentTaskInput[] = hasBatch ? params.tasks! : [{ ...params, task: params.task! }];
				const config = loadSubagentModels();
				const tasks = inputs.map((input) => resolveSubagentTask(input, defaults, config));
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
		description: `Give an idle, failed, or cancelled subagent with a usable saved session a related task or an answer to a blocking question. Returns acceptance immediately. ${BACKGROUND_GUIDANCE} Keeps its model, cwd and context, with the parent's current approval mode. Pi retains its thinking level and tools with current guidance and Fast preference${worker ? "." : "; Vibe rereads slot effort. Loading a Vibe session may resume unfinished work; check for side effects before retrying."} Protocol/approval-policy failures and missing sessions cannot be recovered.`,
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
		description: `List subagents briefly, or pass an ID for progress, latest outcome, and task and lifetime usage. ${STATUS_GUIDANCE}`,
		parameters: Type.Object({ id: Type.Optional(Type.String({ description: "Run ID; omit to list all" })) }),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			return subagentResult("status", requireHistory(ctx).manager.status(params.id), params.id ? formatResults : formatStatusList);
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

	pi.registerShortcut(JOBS_SHORTCUT, {
		description: "Toggle the background task inspector",
		handler: async () => history?.widget?.inspect(),
	});
	function taskCompletions(prefix: string, command: "jobs" | "subagents") {
		return completeWord(prefix, words => {
			if (!words.length) return command === "jobs" ? ["cancel"] : ["live", "cancel"];
			if (words.length !== 1 || words[0] !== "cancel" || !history || history.stopping) return [];
			const { manager, coordinator } = history;
			const choices: Choice[] = [];
			const runs = command === "jobs" ? manager.activeSnapshots() : manager.status().filter(canCancel);
			for (const run of runs) choices.push([run.id, `${run.status}: ${commandPreview(run.task)}`]);
			if (command === "jobs") {
				for (const job of coordinator.jobs.status()) {
					if (job.status === "running") choices.push([job.id, commandPreview(job.command)]);
				}
			}
			return [...choices, ["all", `Cancel all ${command}`]];
		});
	}

	pi.registerCommand("subagents", {
		getArgumentCompletions: prefix => taskCompletions(prefix, "subagents"),
		description: "Show status, inspect active tasks with /subagents live, or /subagents cancel <id|all>",
		handler: async (args, ctx) => {
			const { manager, widget } = requireHistory(ctx);
			const [action, id] = (args ?? "").trim().split(/\s+/, 2);
			if (action === "live" && ctx.mode === "tui" && widget) return widget.inspect();
			if (action === "cancel") {
				const results = await manager.cancel(id && id !== "all" ? id : undefined);
				ctx.ui.notify(formatStatusResults(results), "info");
				return;
			}
			ctx.ui.notify(formatStatusResults(manager.status()), "info");
		},
	});

	pi.registerCommand("jobs", {
		getArgumentCompletions: prefix => taskCompletions(prefix, "jobs"),
		description: "Inspect background jobs or cancel active work with /jobs cancel <id|all>",
		handler: async (args, ctx) => {
			const { coordinator: { jobs }, manager, widget } = requireHistory(ctx);
			const [action, id, extra] = args.trim().split(/\s+/);
			if (!action) {
				if (ctx.mode === "tui" && widget) return widget.inspect();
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
		getArgumentCompletions: prefix => completeWord(prefix, words => {
			if (!words.length) return ["execution", "judgment"];
			if (words[0] !== "execution" && words[0] !== "judgment") return [];
			if (words.length === 1) return [["clear", "Unset preferred model"], ["effort", "Set reasoning effort"]];
			return words.length === 2 && words[1] === "effort" ? [...THINKING_LEVELS, "clear"] : [];
		}),
		description: "Show or set preferred subagent models and effort for execution and judgment",
		handler: async (args, ctx) => {
			const [slotRaw, action, level, ...extra] = (args ?? "").trim().split(/\s+/);
			const usage = "usage: /subagent-models [execution|judgment [clear|effort <level|clear>]]";
			if (!slotRaw) {
				const config = loadSubagentModels();
				const execution = config.execution ? formatModelRef(config.execution) : "not set";
				const judgment = config.judgment ? formatModelRef(config.judgment) : "not set";
				ctx.ui.notify(
					[
						`Execution subagent model: ${execution}`,
						`Judgment subagent model: ${judgment}`,
						SLOT_GUIDANCE,
						"Use /subagent-models <slot> to pick a model, <slot> clear to unset, or <slot> effort <level|clear> to set or clear effort.",
					].join("\n"),
					"info",
				);
				return;
			}
			if ((slotRaw !== "execution" && slotRaw !== "judgment") || extra.length > 0 || (action !== "effort" && level !== undefined)) {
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
			const model = await pickSubagentModel(ctx, slot, { aliases });
			if (!model) return;
			registerSubagentTool(loadSubagentModels());
			ctx.ui.notify(`subagent-models: ${slot} set to ${model.provider}/${model.id}`, "info");
		},
	});

}
