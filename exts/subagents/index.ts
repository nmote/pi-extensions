import { SUBAGENTS_STATUS_KEY } from "../shared/footer-status.ts";
import { realpathSync, writeSync } from "node:fs";
import {
	type AgentToolResult,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	type ExtensionContext,
	getMarkdownTheme,
	type SessionManager,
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
import { SubagentManager, type ConsumedRunUsage, type SubagentSnapshot, type UsageTotals } from "./manager.ts";
import { restoreSubagents, SUBAGENT_STATE_ENTRY, subagentState, upgradeSubagentSnapshot } from "./state.ts";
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
import { createProgressReporter, type SubagentDetails } from "./progress.ts";
import { formatSpawnCall } from "./purpose.ts";
import {
	formatActivity,
	formatExpandedMetadata,
	formatResultHeading,
	formatRunStatus,
	progressText,
} from "./status.ts";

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

function usageIsEmpty(usage: UsageTotals): boolean {
	return usage.totalTokens === 0 && usage.cost.total === 0;
}

// Record consumed subagent usage on the parent session as model-attributed usage
// entries (keyed "subagent/<provider>/<model>") so /session breaks subagent cost
// out per model. The tool result itself carries no usage field, so the session
// total does not double-count. ctx.sessionManager is typed read-only, but the
// runtime object is the full SessionManager.
function recordSubagentUsage(ctx: ExtensionContext | undefined, consumed: ConsumedRunUsage[]): void {
	const sessionManager = ctx?.sessionManager as SessionManager | undefined;
	if (!sessionManager?.appendUsage) return;
	for (const entry of consumed) {
		if (usageIsEmpty(entry.usage)) continue;
		try {
			sessionManager.appendUsage("subagent", "subagent", entry.model ?? "unknown", entry.usage, `subagent ${entry.id}`);
		} catch (error) {
			// Accounting must not fail the tool call.
			const message = `Could not record subagent usage: ${error instanceof Error ? error.message : String(error)}`;
			if (ctx?.hasUI) ctx.ui.notify(message, "error");
			else console.error(message);
		}
	}
}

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
	if (!expanded) {
		try {
			parentCwd = realpathSync(parentCwd);
		} catch {
			// Historical working directories may be unavailable.
		}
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
	return {
		content: [{ type: "text" as const, text: formatResults(results) }],
		details: { operation, results } satisfies SubagentDetails,
	};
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

	const discovery = discoverNamedAgents();
	const namedAgents = discovery.agents;
	let catalogListed = false;
	let catalogAvailable = false;
	// Tool calls in one turn can run concurrently; the parent must see the catalog result first.
	pi.on("turn_start", () => { catalogAvailable = catalogListed; });
	let statusContext: ExtensionContext | undefined;
	function refreshStatus(count: number): void {
		if (!statusContext?.hasUI) return;
		statusContext.ui.setStatus(SUBAGENTS_STATUS_KEY, count ? statusContext.ui.theme.fg("dim", `[subagents: ${count} live]`) : undefined);
	}
	const manager = new SubagentManager({
		getFastMode: () => getFastMode(pi),
		onLiveCountChange: refreshStatus,
		onAutoApproveStat: (stat) => pi.events.emit(AUTO_APPROVE_STAT_CHANNEL, { stat }),
		onStat: (stat) => pi.events.emit(AUTO_APPROVE_STAT_CHANNEL, { stat }),
		onGuidanceRequest: (request, ctx) => requestGuidance(pi, ctx, request),
		onApprovalRequest: (ctx, title, choices) => requestApprovalDialog(pi, ctx, title, choices),
		onEvaluateCall: (ctx, tool, rawInput) => evaluateVibeCall(pi, ctx, tool, rawInput, ctx.cwd),
		onStateChange: (runs) => {
			try {
				pi.appendEntry(SUBAGENT_STATE_ENTRY, subagentState(runs));
			} catch (error) {
				// Persistence failures must not prevent child process cleanup.
				const message = `Could not save subagent state: ${error instanceof Error ? error.message : String(error)}`;
				if (statusContext?.hasUI) statusContext.ui.notify(message, "error");
				else console.error(message);
			}
		},
	});

	pi.on("session_start", (_event, ctx) => {
		statusContext = ctx;
		manager.restore(restoreSubagents(ctx.sessionManager.getBranch()));
		refreshStatus(manager.liveCount());
	});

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
			description: `Delegate one task or a concurrent batch to supervised agents: backend 'pi' (default) or 'vibe' for Mistral Vibe via vibe-acp. Call list_subagents before selecting a named agent; general delegation needs no lookup. Each task may select its cwd, thinking level, and routine or complex slot. Only Pi accepts a per-call model; Vibe uses /vibe-subagent-model. Children that finish remain idle with their context. Use subagent_continue to answer a blocking question or assign related work, and subagent_cancel to end a child. ${policy.text}`,
			promptSnippet: "Delegate substantial, focused work to isolated supervised agents",
			promptGuidelines: [
				"Use subagent only when independent investigation has clear value over startup and context-transfer cost. Work directly on trivial, mechanical, narrowly scoped, or directly verifiable tasks.",
				"Before using subagent for review, inspect the change, identify a concrete risk, and select only specialties that match it. Treat delegation as one checkpoint per logical change.",
				"Call list_subagents before setting subagent.agent or any subagent.tasks[].agent; use the returned descriptions to choose a named agent. General subagents do not need this lookup.",
				"Do not use subagent to repeat a review unless later work materially changes the behavior or risk reviewed. Scope each task to the concrete question and relevant files or functions.",
				"Reuse an idle, failed, or cancelled subagent with a usable saved session via subagent_continue so it retains context; consider the interruption before retrying. Use subagent_cancel to end it when finished.",
				"When a subagent reports a blocking question, answer from context if possible; otherwise ask the user. Pass the answer and next step via subagent_continue.",
				"Subagent runs outside the parent's working directory tree require direct user approval.",
				"Do not run parallel write-capable subagent tasks in the same worktree unless their changes are explicitly partitioned.",
				...policy.guidelines,
			],
			parameters: SpawnParams,
			async execute(_toolCallId, params, signal, onUpdate, ctx) {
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
				const reporter = createProgressReporter(ctx.mode === "tui", "spawn", onUpdate);
				let results: SubagentSnapshot[];
				try {
					results = await manager.start(tasks, ctx.cwd, ctx, reporter.publish, signal);
				} finally {
					reporter.stop();
				}
				recordSubagentUsage(ctx, manager.consumeUsageEntries(results.map((result) => result.id)));
				return subagentResult("spawn", results);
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
		description: "Give an idle, failed, or cancelled subagent with a usable saved session a related task or an answer to a blocking question, retaining its conversation context. Failed and cancelled children reopen from persisted context; consider the interruption before retrying. Reuses its agent and cwd. Pi keeps its model, thinking level, and tools and inherits current session guidance and Fast preference; Vibe rereads saved preferences. Inherits the parent's current approval mode. Protocol/approval-policy failures and missing sessions cannot be recovered.",
		parameters: Type.Object({
			id: Type.String({ minLength: 1, description: "Idle, failed, or cancelled subagent ID with a usable saved session" }),
			task: Type.String({ minLength: 1, description: "Follow-up task or answer and next step" }),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const reporter = createProgressReporter(ctx.mode === "tui", "continue", onUpdate);
			let result: SubagentSnapshot;
			try {
				result = await manager.continue(params.id, params.task, () => getAutoApproveMode(pi), ctx, reporter.publish, signal);
			} finally {
				reporter.stop();
			}
			recordSubagentUsage(ctx, manager.consumeUsageEntries([result.id]));
			return subagentResult("continue", [result]);
		},
		renderResult: renderSubagentResult,
	});

	pi.registerTool({
		name: "subagent_status",
		label: "Subagent Status",
		description: "Inspect one subagent or all agents in the current parent session, including latest-task output, task usage, and lifetime usage totals.",
		parameters: Type.Object({ id: Type.Optional(Type.String({ description: "Run ID; omit to list all" })) }),
		async execute(_toolCallId, params) {
			return subagentResult("status", manager.status(params.id));
		},
	});

	pi.registerTool({
		name: "subagent_cancel",
		label: "Cancel Subagent",
		description: "End one subagent, including an idle one, releasing its process and context. Omit id to end all live subagents. Ended agents cannot be reused.",
		parameters: Type.Object({ id: Type.Optional(Type.String({ description: "Subagent ID; omit to end all live subagents" })) }),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const results = await manager.cancel(params.id);
			recordSubagentUsage(ctx, manager.consumeUsageEntries(results.map((result) => result.id)));
			return subagentResult("cancel", results);
		},
	});

	pi.registerCommand("subagents", {
		description: "Show subagent status, or /subagents cancel <id|all>",
		handler: async (args, ctx) => {
			const [action, id] = (args ?? "").trim().split(/\s+/, 2);
			if (action === "cancel") {
				const results = await manager.cancel(id && id !== "all" ? id : undefined);
				recordSubagentUsage(ctx, manager.consumeUsageEntries(results.map((result) => result.id)));
				ctx.ui.notify(formatStatusResults(results), "info");
				return;
			}
			const diagnostics = discovery.errors.length ? `\n\nNamed agent errors:\n${discovery.errors.join("\n")}` : "";
			ctx.ui.notify(`${formatStatusResults(manager.status())}${diagnostics}`, discovery.errors.length ? "warning" : "info");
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

	pi.on("session_shutdown", async () => {
		refreshStatus(0);
		statusContext = undefined;
		await manager.shutdown();
	});
}
