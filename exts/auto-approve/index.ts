/**
 * Auto-Approve Extension ("auto mode")
 *
 * Reduces approval fatigue by classifying each tool call at the single control
 * point pi exposes (the `tool_call` event) into: auto-approve, block, or prompt.
 *
 * Modes (govern only calls that match NEITHER the allow nor the deny list):
 *   - manual : prompt the user
 *   - auto   : evaluate with a small configurable model; "allow" runs, while
 *              "review" rejects the call and offers explicit human escalation
 *   - yolo   : auto-approve (the deny list still blocks)
 *
 * Precedence (all modes): deny list > global skill read / Pi install read /
 * in-scope file access > allow list > mode. Matching context rules only
 * supplement model evaluation; they never override allow or deny decisions.
 * Session guidance supersedes conflicting evaluator policy within its scope
 * and is shared with subagents.
 * The deny list always wins, including in yolo.
 *
 * Fail-closed: in non-interactive contexts (no UI), anything that would prompt
 * the user is blocked instead. Evaluator failures are never allowed; their
 * rejection invites a retry, a different approach, or escalation.
 *
 * The evaluator uses the shared small model (shared/small-model.ts, managed
 * via /small-model). There is no default: the first time auto mode needs to
 * evaluate a command, you are asked to pick one.
 *
 * Config: ~/.pi/agent/extensions/auto-approve.json (global only).
 */

import { completeWord } from "../shared/completions.ts";
import { AUTO_APPROVE_STATUS_KEY, AUTO_APPROVE_EVAL_STATUS_KEY } from "../shared/footer-status.ts";
import { createBestEffortUsageReporter, UsageLifecycle } from "../shared/background-usage.ts";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	getAgentDir,
	getDocsPath,
	getExamplesPath,
	getPackageDir,
	getReadmePath,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { workerId } from "../backlog/task.ts";
import { noPublication, workerActions, workerTools } from "./worker.ts";
import { effectiveGuidance, registerBacklogGuidance, workerEvaluation } from "./backlog-guidance.ts";
import { protectsBacklog } from "./backlog-protection.ts";
import { EVALUATOR_CACHE_ENTRY, EvaluatorCache } from "./cache.ts";
import { ApprovalQueue } from "./approval-queue.ts";
import { deleteGuidancePreset, listGuidancePresets, loadGuidancePreset, saveGuidancePreset, validatePresetName } from "./guidance-presets.ts";
import { pickGuidancePreset } from "./guidance-preset-picker.ts";
import { loadBuiltinRoots, supplementalRoots } from "./builtin-roots.ts";
import {
	type AutoApproveConfig, BACKENDS, EFFORTS, type EvaluatorBackend, isBackend, isEffort, isMode, loadConfig,
	type Mode, MODES, saveEvaluatorBackend, saveEvaluatorEffort,
} from "./config.ts";
import {
	absoluteToolPath,
	buildMatchInput,
	evaluatorInstructions,
	exactCallSignature,
	isAgentSkillRead,
	isPathWithinRoots,
	isVersionControlMetadataPath,
	type MatchInput,
	matchesAny,
	matchesAnyDeny,
	matchingInstructions,
	symlinkNote,
} from "./rules.ts";
import { type EvaluationResult, evaluateSafety } from "./evaluator.ts";
import { evaluateSafetyHybrid, HYBRID_CONFIDENCE_THRESHOLD } from "./hybrid-evaluator.ts";
import { explainJevDenial } from "./denial-explanation.ts";
import { EVAL_LOG_SCHEMA_VERSION, type EvalLogRecord } from "./eval-log.ts";
import { EvalLogWriter } from "./eval-writer.ts";
import { realPathOf } from "./realpath.ts";
import {
	AUTO_APPROVE_STATE_CHANNEL,
	AUTO_APPROVE_STAT_CHANNEL,
	AUTO_APPROVE_TASK_CHANNEL,
	SUBAGENT_TOKEN_ENV,
	type AutoApproveStat,
	isAutoApproveStat,
	tagApprovalTitle,
	tagAutoApproveStat,
} from "../shared/subagent-protocol.ts";
import { ensureSmallModel, loadSmallModel } from "../shared/small-model.ts";
import { SandboxSession } from "../sandbox/session.ts";
import { registerEditRenderer } from "../sandbox/files.ts";
import { inferGrants } from "../sandbox/inference.ts";
import { type GuidanceGrants, type InferGrants, parseGuidanceGrants, reviewGuidanceGrants } from "../sandbox/guidance.ts";
import {
	APPROVAL_DIALOG_CHANNEL, APPROVAL_GUIDANCE_CHANNEL, type ApprovalDialogRequest,
	type ApprovalGuidance, type GuidanceEdit, type GuidanceRequest,
	cancellableEditor, guidanceTitle, isApprovalGuidance, isGuidanceRequest, parseGuidanceRequest, decodeGuidanceResponse, GuidanceError, isGuidanceError,
	EDIT_GUIDANCE_CHOICE, LOAD_GUIDANCE_CHOICE, ESCALATION_CHOICES, formatToolCallPreview,
} from "../shared/approval-guidance.ts";

const builtinRoots = loadBuiltinRoots();
const WRITE_TOOLS = new Set(["write", "edit"]);
const APPROVAL_TOOL = "request_tool_approval";
const INLINE_SCRIPT_GUIDELINE = "Run small ad-hoc scripts inline using a quoted heredoc (e.g. `python3 - <<'EOF'`) rather than writing and executing a temporary script, so the approval evaluator can inspect the full body. Prefer `edit` for small, targeted file changes.";
const MEMO_ENTRY = "auto-approve-memo";
const HUMAN_DENY_ENTRY = "auto-approve-human-deny";
const MODE_ENTRY = "auto-approve-mode";
const STATS_ENTRY = "auto-approve-stats";
const GUIDANCE_ENTRY = "auto-approve-guidance";

type Stats = Record<AutoApproveStat, number>;

interface PendingApproval {
	key: string;
	toolName: string;
	input: MatchInput;
	cwd: string;
	reason: string;
}

function emptyStats(): Stats {
	return {
		evaluatorAllows: 0,
		softRejections: 0,
		evaluatorFailures: 0,
		jevChatFallbacks: 0,
		escalations: 0,
		humanApprovals: 0,
		humanDenials: 0,
	};
}

function restoredStats(value: unknown): Stats | undefined {
	if (!value || typeof value !== "object") return undefined;
	const candidate = value as Partial<Record<AutoApproveStat, unknown>>;
	const result = emptyStats();
	for (const key of Object.keys(result) as AutoApproveStat[]) {
		if (key === "jevChatFallbacks" && candidate[key] === undefined) continue;
		if (typeof candidate[key] !== "number" || candidate[key] < 0 || !Number.isInteger(candidate[key])) return undefined;
		result[key] = candidate[key];
	}
	return result;
}

function modeLabel(mode: Mode): string {
	return { manual: "✋ manual", auto: "🤖 auto", yolo: "☠️  yolo" }[mode];
}

export default function autoApprove(pi: ExtensionAPI): void {
	const sandbox = new SandboxSession(pi);
	registerEditRenderer(pi, sandbox);
	registerAutoApprove(pi, sandbox, inferGrants);
}

type GuidanceSandbox = Pick<SandboxSession, "start" | "stop" | "setGrants" | "registerCommand" | "enabled" | "generationId"> & Partial<Pick<SandboxSession, "coverageError" | "checkReady">>;

export function registerAutoApprove(pi: ExtensionAPI, sandbox: GuidanceSandbox, infer: InferGrants): void {
	const agentDir = getAgentDir();
	const skillsDir = resolve(agentDir, "skills");
	// Resolved from the running installation and agent dir, so release updates
	// apply on restart. The install dir is ~/.pi/agent/install by default.
	const installReadRoots = [
		resolve(getAgentDir(), "install"),
		getReadmePath(),
		getDocsPath(),
		getExamplesPath(),
		join(getPackageDir(), "CHANGELOG.md"),
	];
	const homeDir = homedir();
	const childToken = process.env[SUBAGENT_TOKEN_ENV];
	const worker = workerId();
	let workerError: string | undefined = "Bakery approval policy not initialized";
	const origin = worker ? "bakery" : "interactive";
	let config: AutoApproveConfig = loadConfig({ origin });
	let mode: Mode = config.defaultMode;
	// Session-scoped exact calls the user explicitly allowed or denied.
	const alwaysAllow = new Set<string>();
	const humanDenied = new Set<string>();
	const oneShotAllow = new Map<string, number>();
	// Evaluator outputs and counters persist as custom session entries.
	const evaluatorCache = new EvaluatorCache();
	const pendingApprovals = new Map<string, PendingApproval>();
	const approvalQueue = new ApprovalQueue();
	let stats = emptyStats();
	let guidance: ApprovalGuidance = { text: "", revision: 0 };
	let grants: GuidanceGrants | undefined;
	let sessionId: string | undefined;
	let branchGeneration = 0;
	let lastUsedPreset: string | undefined;
	const usageLifecycle = new UsageLifecycle();

	function restoreGuidance(ctx: ExtensionContext, moved = false): void {
		if (worker) return;
		const entry = ctx.sessionManager.getBranch().filter((e) => e.type === "custom" && e.customType === GUIDANCE_ENTRY).at(-1);
		const data: unknown = entry?.type === "custom" ? entry.data : undefined;
		const restored = isApprovalGuidance(data) ? data : { text: "", revision: 0 };
		// Never reuse a wire revision after tree navigation, even when returning to the same entry.
		const { text } = restored;
		const revision = moved ? Math.max(guidance.revision, restored.revision) + 1 : restored.revision;
		grants = !childToken && text.trim() ? parseGuidanceGrants((restored as { grants?: unknown }).grants) : undefined;
		guidance = { text, revision };
	}

	function assertSession(ctx: ExtensionContext): void {
		if (ctx.signal?.aborted) throw new GuidanceError("REQUEST_CANCELLED", "Session guidance request cancelled");
		if (sessionId === undefined || ctx.sessionManager.getSessionId() !== sessionId) {
			throw new GuidanceError("GUIDANCE_UNAVAILABLE", "Session guidance belongs to a different session");
		}
	}

	function assertRevision(expected: number): void {
		if (expected !== guidance.revision) throw new GuidanceError("GUIDANCE_REVISION_CONFLICT", "Session guidance changed while editing; reopen the editor");
	}

	function guidanceGuard(ctx: ExtensionContext, checkPolicy = true): (signal?: AbortSignal) => void {
		const branch = branchGeneration;
		const leaf = ctx.sessionManager.getLeafId();
		const revision = guidance.revision;
		const generation = sandbox.generationId;
		const check = (signal?: AbortSignal) => {
			if (signal?.aborted) throw new GuidanceError("REQUEST_CANCELLED", "Session guidance request cancelled");
			assertSession(ctx);
			if (branch !== branchGeneration || (leaf && leaf !== ctx.sessionManager.getLeafId() &&
				!ctx.sessionManager.getBranch().some((entry) => entry.id === leaf))) {
				throw new GuidanceError("GUIDANCE_REVISION_CONFLICT", "Session branch changed; reopen the editor");
			}
			if (checkPolicy && !childToken) {
				assertRevision(revision);
				if (generation !== sandbox.generationId) throw new GuidanceError("GUIDANCE_REVISION_CONFLICT", "Sandbox changed while editing; reopen the editor");
			}
		};
		check();
		return check;
	}

	function guidanceWarning(ctx: ExtensionContext, error: unknown): void {
		if (!ctx.signal?.aborted && (!isGuidanceError(error) || error.code !== "REQUEST_CANCELLED")) {
			ctx.ui.notify(`Auto-approve: ${error instanceof Error ? error.message : error}`, "warning");
		}
	}

	async function applyGuidance(edit: GuidanceEdit, ctx: ExtensionContext & { signal: AbortSignal }, checkCurrent: () => void): Promise<ApprovalGuidance> {
		checkCurrent();
		assertRevision(edit.expectedRevision);
		const { text } = edit;
		let nextGrants: GuidanceGrants | undefined;
		if (sandbox.enabled && text.trim()) {
			if (!ctx.hasUI) throw new GuidanceError("GUIDANCE_UNAVAILABLE", "Sandbox guidance requires a user UI");
			const preset = edit.presetName ? loadGuidancePreset(edit.presetName) : undefined;
			nextGrants = await reviewGuidanceGrants(ctx, ctx.signal, text, grants,
				preset?.text === text ? preset.grants : undefined, infer, checkCurrent);
		}
		checkCurrent();
		const next = { text, revision: guidance.revision + 1 };
		pi.appendEntry(GUIDANCE_ENTRY, { ...next, ...(nextGrants ? { grants: nextGrants } : {}) });
		grants = nextGrants;
		sandbox.setGrants(grants);
		adoptGuidance(next, ctx);
		if (edit.presetName) lastUsedPreset = edit.presetName;
		return { ...next };
	}

	async function applyInDialog(edit: GuidanceEdit, ctx: ExtensionContext & { signal: AbortSignal }, checkCurrent: () => void): Promise<void> {
		checkCurrent();
		if (childToken) await exchangeGuidance(edit, ctx);
		else await applyGuidance(edit, ctx, checkCurrent);
	}

	async function queueGuidance(edit: GuidanceEdit, ctx: ExtensionContext): Promise<ApprovalGuidance> {
		assertRevision(edit.expectedRevision);
		const check = guidanceGuard(ctx);
		let result: ApprovalGuidance | undefined;
		await approvalQueue.select(async (signal) => {
			result = await applyGuidance(edit, { ...ctx, signal }, () => check(signal));
			return undefined;
		}, ctx.signal);
		if (!result) throw new GuidanceError("REQUEST_CANCELLED", "Session guidance request cancelled");
		return result;
	}

	if (!worker) sandbox.registerCommand(async (ctx) => {
		if (childToken || !ctx.hasUI || !sandbox.enabled || !guidance.text.trim() || grants) return;
		try {
			await queueGuidance({ action: "set", text: guidance.text, expectedRevision: guidance.revision }, ctx);
		} catch (error) {
			guidanceWarning(ctx, error);
		}
	});

	function adoptGuidance(next: ApprovalGuidance, ctx: ExtensionContext): void {
		if (next.revision !== guidance.revision || next.text !== guidance.text) evaluatorCache.clear();
		guidance = { ...next };
		updateStatus(ctx);
	}

	if (!worker && !childToken) registerBacklogGuidance(pi, approvalQueue, () => guidance);

	async function exchangeGuidance(request: GuidanceRequest, ctx: ExtensionContext): Promise<ApprovalGuidance> {
		assertSession(ctx);
		if (!isGuidanceRequest(request)) throw new GuidanceError("GUIDANCE_UNAVAILABLE", "Invalid session guidance request");
		if (childToken) {
			const check = guidanceGuard(ctx, false);
			// Managed children route this exact token-marked request to their parent, not the user.
			const response = await ctx.ui.input(guidanceTitle(childToken), JSON.stringify(request), {
				signal: ctx.signal, ...(request.action !== "set" ? { timeout: 10000 } : {}),
			});
			check();
			let value: ApprovalGuidance;
			try {
				value = decodeGuidanceResponse(response);
			} catch (error) {
				if (isGuidanceError(error) && error.code === "PROTOCOL_MISMATCH") {
					ctx.ui.notify(`Subagent protocol failure: ${error.message}`, "error");
					ctx.shutdown();
				}
				throw error;
			}
			if (request.action !== "effective") adoptGuidance(value, ctx);
			if (request.action === "set" && request.presetName) lastUsedPreset = request.presetName;
			return { ...value };
		}
		if (request.action === "get") return { ...guidance };
		if (request.action === "effective") {
			const policy = await effectiveGuidance(ctx, () => guidance);
			assertSession(ctx);
			return policy;
		}
		return queueGuidance({ ...request }, ctx);
	}

	async function evaluationPolicy(ctx: ExtensionContext, tool: string) {
		if (worker && !childToken && tool === "bash") {
			assertSession(ctx);
			const result = await workerEvaluation(ctx, worker, () => guidance);
			assertSession(ctx);
			return result;
		}
		const policy = await exchangeGuidance({ action: "effective" }, ctx);
		return { policy, instruction: worker && tool === "bash" ? noPublication : undefined };
	}

	pi.events.on(APPROVAL_GUIDANCE_CHANNEL, (data) => {
		const event = data as {
			request: GuidanceRequest; ctx: ExtensionContext; respond: (value: Promise<ApprovalGuidance>) => void;
		};
		event.respond(exchangeGuidance(event.request, event.ctx));
	});

	pi.events.on(APPROVAL_DIALOG_CHANNEL, (data) => {
		const request = data as ApprovalDialogRequest;
		request.respond(selectApproval(request.ctx, request.title, request.choices, undefined, true).then(
			(result) => result.signal.aborted ? undefined : result.choice,
		));
	});

	async function collectGuidance(ctx: ExtensionContext, signal: AbortSignal, checkCurrent: () => void, preset?: { name?: string }, forward = false): Promise<GuidanceEdit | undefined> {
		const current = await exchangeGuidance({ action: "get" }, { ...ctx, signal });
		checkCurrent();
		let initial = current.text;
		let presetName: string | undefined;
		let title = "Session approval guidance — main agent and all subagents, including future resumes";
		if (preset) {
			const name = preset.name ?? await pickGuidancePreset(ctx, signal);
			checkCurrent();
			if (!name) return undefined;
			initial = loadGuidancePreset(name).text;
			presetName = name;
			title = `Load preset ${name} — review/edit to replace session guidance for main agent and all subagents, including future resumes`;
		}
		const tagged = tagApprovalTitle(title);
		const text = forward ? await cancellableEditor(ctx, tagged, initial, signal) : await ctx.ui.editor(tagged, initial);
		checkCurrent();
		return text === undefined ? undefined : { action: "set", text, expectedRevision: current.revision, presetName };
	}

	async function selectApproval(
		ctx: ExtensionContext, title: string, choices: string[], signal?: AbortSignal, forward = false,
	): Promise<{ choice: string | undefined; signal: AbortSignal }> {
		return approvalQueue.select(async (dialogSignal) => {
			const dialogCtx = { ...ctx, signal: dialogSignal };
			const options = [...choices];
			for (const option of [EDIT_GUIDANCE_CHOICE, LOAD_GUIDANCE_CHOICE]) {
				if (!options.includes(option)) options.push(option);
			}
			const choice = await ctx.ui.select(tagApprovalTitle(title), options, { signal: dialogSignal });
			try {
				const check = guidanceGuard(dialogCtx);
				const editing = choice === EDIT_GUIDANCE_CHOICE || choice === LOAD_GUIDANCE_CHOICE;
				const edit = editing
					? await collectGuidance(dialogCtx, dialogSignal, check, choice === LOAD_GUIDANCE_CHOICE ? {} : undefined, forward)
					: parseGuidanceRequest(choice);
				if (!editing && edit?.action !== "set") return choice;
				if (edit?.action !== "set" || dialogSignal.aborted) return undefined;
				// Only the originating agent commits, after its own cancellation check.
				// Intermediate parents forward the edit without authorizing a cancelled descendant.
				if (forward) return JSON.stringify(edit);
				await applyInDialog(edit, dialogCtx, check);
				return "Approve once";
			} catch (error) {
				guidanceWarning(dialogCtx, error);
				return undefined;
			}
		}, signal && ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal ?? ctx.signal);
	}

	function resetApprovals(): void {
		approvalQueue.reset();
		oneShotAllow.clear();
		pendingApprovals.clear();
	}

	pi.events.on(AUTO_APPROVE_STATE_CHANNEL, (data) => {
		const request = data as { respond?: (state: { mode: Mode }) => void } | undefined;
		request?.respond?.({ mode, ...(worker && { workerReady: !workerError, workerError }) });
	});

	pi.events.on(AUTO_APPROVE_TASK_CHANNEL, (data) => {
		const request = data as { token?: string; mode?: unknown; ctx: ExtensionContext; respond: () => void };
		const token = process.env[SUBAGENT_TOKEN_ENV];
		if (!token || request?.token !== token || !isMode(request.mode)) return;
		resetApprovals();
		if (worker && (workerError || request.mode !== "auto")) return;
		setMode(request.mode, request.ctx, false);
		request.respond();
	});

	pi.events.on(AUTO_APPROVE_STAT_CHANNEL, (data) => {
		const stat = (data as { stat?: unknown } | undefined)?.stat;
		if (isAutoApproveStat(stat)) record(stat);
	});

	pi.registerFlag("auto", {
		description: "Auto-approval mode: manual | auto | yolo",
		type: "string",
	});

	function updateStatus(ctx: ExtensionContext): void {
		const color = mode === "yolo" ? "error" : mode === "auto" ? "accent" : "warning";
		ctx.ui.setStatus(AUTO_APPROVE_STATUS_KEY, ctx.ui.theme.fg(color, `[${modeLabel(mode)}${guidance.text ? " · session guidance" : ""}]`));
		if (mode === "yolo") {
			ctx.ui.setWidget("auto-approve", [
				ctx.ui.theme.fg("error", "☠️  YOLO MODE — tool calls auto-approved (deny list still blocks)"),
			]);
		} else {
			ctx.ui.setWidget("auto-approve", undefined);
		}
	}

	function setMode(next: Mode, ctx: ExtensionContext, announce = true): void {
		mode = next;
		pi.appendEntry(MODE_ENTRY, { mode });
		updateStatus(ctx);
		if (announce) ctx.ui.notify(`Auto-approve mode: ${modeLabel(mode)}`, mode === "yolo" ? "warning" : "info");
	}

	function setEffort(effort: AutoApproveConfig["evaluator"]["reasoningEffort"], ctx: ExtensionContext): void {
		try {
			saveEvaluatorEffort(effort);
		} catch (error) {
			ctx.ui.notify(`Auto-approve: could not save evaluator effort: ${error}`, "error");
			return;
		}
		config.evaluator.reasoningEffort = effort;
		evaluatorCache.clear();
		ctx.ui.notify(`Auto-approve evaluator effort: ${effort}`, "info");
	}

	function evaluatorLabel(chatModel?: { provider: string; id: string }): string {
		if (config.evaluator.backend !== "jev") return "chat model (managed by /small-model)";
		const chat = chatModel ? { provider: chatModel.provider, model: chatModel.id } : loadSmallModel();
		return `jev (${config.evaluator.jev.provider}/${config.evaluator.jev.model}) + small model (${chat.provider ?? "unset"}/${chat.model ?? "unset"}; fallback < ${HYBRID_CONFIDENCE_THRESHOLD})`;
	}

	let cachedEvaluatorIdentity: string | undefined;

	function setBackend(backend: EvaluatorBackend, ctx: ExtensionContext, jev?: AutoApproveConfig["evaluator"]["jev"]): void {
		try {
			saveEvaluatorBackend(backend, undefined, jev);
		} catch (error) {
			ctx.ui.notify(`Auto-approve: could not save evaluator backend: ${error}`, "error");
			return;
		}
		config.evaluator.backend = backend;
		if (jev) config.evaluator.jev = jev;
		evaluatorCache.clear();
		ctx.ui.notify(`Auto-approve evaluator: ${evaluatorLabel()}`, "info");
	}

	/** Evaluate with the configured backend; undefined means no evaluator was available. */
	async function evaluateWithBackend(
		ctx: ExtensionContext,
		toolName: string,
		rawInput: Record<string, unknown>,
		instructions: readonly string[],
		policy: ApprovalGuidance,
		chatModel?: Awaited<ReturnType<typeof ensureSmallModel>>,
	): Promise<{ model: { provider: string; id: string }; result: EvaluationResult } | undefined> {
		if (config.evaluator.backend === "jev") {
			const { provider, model } = config.evaluator.jev;
			const classifier = ctx.modelRegistry.findOfType("classifier", provider, model);
			if (!classifier) {
				ctx.ui.notify(`Auto-approve: Jev model ${provider}/${model} not found; check evaluator.jev or run /auto evaluator`, "warning");
				return undefined;
			}
			if (!ctx.modelRegistry.getProviderAuthStatus(provider).configured) {
				ctx.ui.notify(`Auto-approve: Jev credentials missing; run /login ${provider}${provider === "cloudflare-workers-ai" ? " and configure CLOUDFLARE_ACCOUNT_ID" : ""}, or run /auto evaluator`, "warning");
				return undefined;
			}
			const chat = chatModel ?? await ensureSmallModel(ctx, { signal: ctx.signal });
			if (!chat) {
				ctx.ui.notify("Auto-approve: Jev requires an authenticated chat model; configure /small-model", "warning");
				return undefined;
			}
			const reportUsage = createBestEffortUsageReporter(pi, ctx, usageLifecycle);
			const evaluatorCtx = { cwd: ctx.cwd, signal: ctx.signal, modelRegistry: ctx.modelRegistry, reportUsage };
			const result = await evaluateSafetyHybrid(classifier, chat, evaluatorCtx, toolName, rawInput, config.evaluator, instructions, policy);
			if (result.routing?.fallbackUsed) record("jevChatFallbacks", ctx);
			return {
				model: result.routing?.fallbackUsed ? chat : { provider: classifier.provider, id: classifier.id },
				result: result.routing?.fallbackUsed ? result
					: await explainJevDenial(result, ctx, toolName, rawInput, config.evaluator, instructions, policy, reportUsage),
			};
		}
		const model = await ensureSmallModel(ctx);
		if (!model) return undefined;
		const reportUsage = createBestEffortUsageReporter(pi, ctx, usageLifecycle);
		return {
			model: { provider: model.provider, id: model.id },
			result: await evaluateSafety(model, { cwd: ctx.cwd, signal: ctx.signal, modelRegistry: ctx.modelRegistry, reportUsage },
				toolName, rawInput, config.evaluator, instructions, policy),
		};
	}

	function freezeValue(value: unknown, seen = new Set<object>()): void {
		if (!value || typeof value !== "object" || seen.has(value)) return;
		seen.add(value);
		for (const child of Object.values(value as Record<string, unknown>)) freezeValue(child, seen);
		Object.freeze(value);
	}

	function lockToolInput(event: { input: Record<string, unknown> }): void {
		freezeValue(event.input);
		Object.defineProperty(event, "input", {
			value: event.input,
			writable: false,
			configurable: false,
			enumerable: true,
		});
	}

	function record(stat: AutoApproveStat, ctx?: ExtensionContext): void {
		stats[stat]++;
		pi.appendEntry(STATS_ENTRY, { ...stats });
		if (ctx) {
			const notification = tagAutoApproveStat(stat);
			if (notification) ctx.ui.notify(notification, "info");
		}
	}

	/** Lexical absolute and symlink-resolved forms of a tool path. */
	function toolPaths(path: unknown, cwd: string): { abs: string; real: string | undefined } | undefined {
		if (typeof path !== "string") return undefined;
		const abs = absoluteToolPath(path, cwd, homeDir);
		return abs === undefined ? undefined : { abs, real: realPathOf(abs) };
	}

	/** Trusted evaluator context: the path scope, matching context rules, then any symlink note. */
	function evaluatorContext(input: MatchInput, cwd: string): EvalLogRecord["structuredContext"] {
		// The skills and install roots are read-only here so bash can inspect
		// what the read tool may.
		const writeRoots = [...config.writeRoots];
		const readRoots = [skillsDir, ...installReadRoots, ...config.readRoots];
		const instructions = evaluatorInstructions(input, cwd, {
			writeRoots,
			readRoots,
			matchedInstructions: matchingInstructions(config.context, input),
			homeDir,
			realPath: realPathOf,
		});
		return { ...supplementalRoots({ writeRoots, readRoots }, [skillsDir, ...installReadRoots], builtinRoots), instructions };
	}

	const evalWriter = new EvalLogWriter(agentDir);

	/** Best-effort curation log of a real evaluator attempt; never affects approval. */
	function logEvaluation(
		ctx: ExtensionContext,
		status: EvalLogRecord["status"],
		attempt: {
			toolName: string;
			rawInput: Record<string, unknown>;
			context: EvalLogRecord["structuredContext"];
			policy: ApprovalGuidance;
			effort: EvalLogRecord["effort"];
			model: { provider: string; id: string };
			result: EvaluationResult;
		},
	): void {
		if (!config.logEvaluations) return;
		evalWriter.log(
			{
				schemaVersion: EVAL_LOG_SCHEMA_VERSION,
				timestamp: Date.now(),
				tool: attempt.toolName,
				input: attempt.rawInput,
				cwd: ctx.cwd,
				structuredContext: attempt.context,
				guidance: attempt.policy.text ? { text: attempt.policy.text, revision: attempt.policy.revision } : null,
				model: { provider: attempt.model.provider, model: attempt.model.id },
				effort: attempt.effort,
				...(attempt.result.routing ? { routing: {
					classifierModel: attempt.result.routing.classifierModel,
					chatModel: attempt.result.routing.chatModel,
					classifierChoice: attempt.result.routing.classifierChoice,
					confidence: attempt.result.routing.confidence,
					fallbackUsed: attempt.result.routing.fallbackUsed,
				} } : {}),
				decision: attempt.result.decision,
				reason: attempt.result.reason,
				status,
			},
			(message) => ctx.ui.notify(message, "warning"),
		);
	}

	function approvalKey(toolName: string, input: Record<string, unknown>, cwd: string): string | undefined {
		return exactCallSignature(toolName, input, cwd);
	}

	function softReject(
		ctx: ExtensionContext,
		toolName: string,
		rawInput: Record<string, unknown>,
		input: MatchInput,
		reason: string,
		evaluatorFailure = false,
	): { block: true; reason: string } {
		record("softRejections", ctx);
		if (evaluatorFailure) record("evaluatorFailures", ctx);
		if (worker) {
			const next = childToken ? "Report any blocker to your parent." : "If policy must change, message your Bakery parent with needsReply, or use ask with guidance_change if you are the execution root.";
			return { block: true, reason: `Auto-approve: ${evaluatorFailure ? "evaluation failed" : "rejected automatically"} — ${reason}\n\nPursue a safer approach. ${next}` };
		}

		const key = approvalKey(toolName, rawInput, ctx.cwd);
		let id: string | undefined;
		if (key) {
			const requestId = randomUUID();
			pendingApprovals.set(requestId, {
				key,
				toolName,
				input: { ...input, raw: structuredClone(rawInput) },
				cwd: ctx.cwd,
				reason,
			});
			id = JSON.stringify(requestId);
		}
		const unescalable = "this call cannot be escalated because its arguments could not be identified exactly.";

		if (evaluatorFailure) {
			const guidance = id
				? `Retry this exact call, try a different approach, or, if this exact call is essential, use ${APPROVAL_TOOL} with requestId ${id} to ask the user.`
				: `Retry this exact call or try a different approach; ${unescalable}`;
			return {
				block: true,
				reason: `Auto-approve: evaluation failed — ${reason}\n\nThis is not a safety decision. ${guidance}`,
			};
		}

		const guidance = id
			? `Pursue a safer approach. If this exact call is essential, use ${APPROVAL_TOOL} with requestId ${id} and explain why no safer alternative works.`
			: `Pursue a safer approach; ${unescalable}`;
		return { block: true, reason: `Auto-approve: rejected automatically — ${reason}\n\n${guidance}` };
	}

	/** Prompt the user to approve/deny a single call. Returns a block result or undefined (approve). */
	async function ask(
		ctx: ExtensionContext,
		toolName: string,
		input: MatchInput,
		key: string | undefined,
		reason: string,
	): Promise<{ block: true; reason: string } | undefined> {
		if (!ctx.hasUI) {
			return { block: true, reason: `Auto-approve: blocked (no UI to confirm). ${reason}. It's fine to pursue a safer path that wouldn't need approval. Do not circumvent or retry this specific action. If you can't proceed safely, stop and tell the user what you need.` };
		}
		const choices = key
			? ["Approve once", "Approve (always this exact call this session)", "Deny"]
			: ["Approve once", "Deny"];
		const decision = await selectApproval(
			ctx, `Approve tool call?\n\n${formatToolCallPreview(toolName, input, ctx.cwd)}\n\n(${reason})`, choices,
		);
		const choice = decision.signal.aborted ? undefined : decision.choice;
		if (choice === "Approve (always this exact call this session)" && key) {
			alwaysAllow.add(key);
			pi.appendEntry(MEMO_ENTRY, { key });
			record("humanApprovals", ctx);
			return undefined;
		}
		if (choice === "Approve once") {
			record("humanApprovals", ctx);
			return undefined;
		}
		if (choice === "Deny") {
			record("humanDenials", ctx);
			return { block: true, reason: `Auto-approve: denied by user. ${reason}. Take a different approach, or ask the user before trying anything similar.` };
		}
		return { block: true, reason: `Auto-approve: approval cancelled. ${reason}. Take a different approach or tell the user what is blocked.` };
	}

	if (!worker) pi.registerTool({
		name: APPROVAL_TOOL,
		label: "Request Tool Approval",
		description: "Ask the user to approve one exact tool call that auto-approve rejected. Use only the requestId from that rejection, and only when no safer approach works.",
		promptSnippet: "Request human approval for an exact tool call rejected by auto-approve",
		promptGuidelines: [
			"Use request_tool_approval only after auto-approve returns a requestId and only when no safer approach can complete the task.",
		],
		parameters: Type.Object({
			requestId: Type.String({ description: "Request ID from the automatic rejection" }),
			justification: Type.String({ description: "Why the exact rejected call is necessary and safer alternatives will not work" }),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const pending = pendingApprovals.get(params.requestId);
			if (!pending) {
				return {
					content: [{ type: "text", text: "This approval request is invalid. Reconsider the action before attempting it again." }],
					details: {},
				};
			}
			pendingApprovals.delete(params.requestId);
			record("escalations", ctx);

			if (!ctx.hasUI) {
				return {
					content: [{ type: "text", text: "Human approval is unavailable. Pursue a safer approach or tell the user what is blocked." }],
					details: {},
				};
			}

			const justification = params.justification.length > 2000
				? `${params.justification.slice(0, 2000)}…`
				: params.justification;
			const decision = await selectApproval(
				ctx,
				`Approve escalated tool call?\n\n${formatToolCallPreview(pending.toolName, pending.input, pending.cwd)}\n\nAgent justification:\n${justification}\n\n(Evaluator: ${pending.reason})`,
				[...ESCALATION_CHOICES], signal,
			);
			const choice = decision.signal.aborted ? undefined : decision.choice;

			if (choice === "Approve once") {
				oneShotAllow.set(pending.key, (oneShotAllow.get(pending.key) ?? 0) + 1);
				record("humanApprovals", ctx);
				return {
					content: [{ type: "text", text: "Approved once. Retry the exact original tool call; changing its arguments requires a new evaluation." }],
					details: {},
				};
			}
			if (choice === "Deny") {
				humanDenied.add(pending.key);
				pi.appendEntry(HUMAN_DENY_ENTRY, { key: pending.key });
				record("humanDenials", ctx);
				return {
					content: [{ type: "text", text: "Denied by the user. Do not retry this call during the session; pursue a safer approach." }],
					details: {},
				};
			}
			return {
				content: [{ type: "text", text: "Approval was cancelled. Pursue a safer approach or tell the user what is blocked." }],
				details: {},
			};
		},
	});

	pi.on("before_agent_start", (event) => {
		const guidelines = event.systemPromptOptions.promptGuidelines;
		if (!guidelines.includes(INLINE_SCRIPT_GUIDELINE)) guidelines.push(INLINE_SCRIPT_GUIDELINE);
	});

	pi.on("tool_call", async (event, ctx) => {
		const toolName = event.toolName;
		const mismatch = sandbox.coverageError?.(toolName);
		if (mismatch) return { block: true, reason: mismatch };
		const rawInput = (event.input ?? {}) as Record<string, unknown>;
		const input = buildMatchInput(toolName, rawInput);
		const key = approvalKey(toolName, rawInput, ctx.cwd);

		// Deny list wins in every mode, including yolo and human approval.
		if (protectsBacklog(toolName, rawInput, ctx.cwd)) return { block: true, reason: "Use the backlog tool; direct writes to backlog storage are prohibited." };
		if (matchesAnyDeny(config.deny, input)) {
			return { block: true, reason: "Auto-approve: matched deny list" };
		}

		if (worker) {
			if (workerError) return { block: true, reason: workerError };
			if (!workerTools(!!childToken).includes(toolName)) return { block: true, reason: "Tool unavailable in this Bakery role" };
			if (childToken && toolName === "backlog" && (!Array.isArray(rawInput.operations) ||
				rawInput.operations.some(op => op?.action !== "list" && op?.action !== "read"))) {
				return { block: true, reason: "Bakery subagents can only list and read backlog items" };
			}
			if (workerActions.has(toolName)) return undefined;
		}

		// The escalation tool only asks the user; it cannot execute the rejected call.
		if (toolName === APPROVAL_TOOL) return undefined;

		if (key && humanDenied.has(key)) {
			return { block: true, reason: "Auto-approve: the user denied this exact call for the session. Pursue a safer approach." };
		}
		const oneShotCount = key ? (oneShotAllow.get(key) ?? 0) : 0;
		if (key && oneShotCount > 0) {
			if (oneShotCount === 1) oneShotAllow.delete(key);
			else oneShotAllow.set(key, oneShotCount - 1);
			lockToolInput(event);
			return undefined;
		}
		if (key && alwaysAllow.has(key)) {
			lockToolInput(event);
			return undefined;
		}

		const path = typeof rawInput.path === "string" ? rawInput.path : "";
		const realPath = toolPaths(path, ctx.cwd)?.real;
		if (
			toolName === "read" ||
			(!isVersionControlMetadataPath(path, ctx.cwd, homeDir) &&
				!(realPath !== undefined && isVersionControlMetadataPath(realPath, ctx.cwd)))
		) {
			// Global skills load without requiring a machine-specific allow-list entry.
			// Lexical, since skill installers may symlink into the skills directory.
			if (isAgentSkillRead(input, agentDir, ctx.cwd, homeDir)) return undefined;

			// Scope checks require both the literal and symlink-resolved paths to be in scope.
			// Relative configured roots resolve against the tool event's cwd.
			const inWriteScope = isPathWithinRoots(path, ctx.cwd, config.writeRoots, ctx.cwd, homeDir, realPathOf);

			// Reads within cwd, the write scope, readRoots, or the Pi install
			// dir / installation docs/examples are auto-approved.
			if (
				toolName === "read" &&
				(inWriteScope ||
					isPathWithinRoots(
						path,
						ctx.cwd,
						[...config.readRoots, ...installReadRoots],
						ctx.cwd,
						homeDir,
						realPathOf,
					))
			) {
				return undefined;
			}

			// Writes/edits within the write scope are auto-approved.
			if (WRITE_TOOLS.has(toolName) && inWriteScope) return undefined;
		}

		// User allow list.
		if (matchesAny(config.allow, input)) return undefined;

		// Unmatched — mode decides.
		if (mode === "yolo") return undefined;

		if (mode === "manual") {
			const note = symlinkNote(input, ctx.cwd, homeDir, realPathOf);
			const decision = await ask(ctx, toolName, input, key, `not in allow/deny list${note ? `; ${note}` : ""}`);
			if (!decision) lockToolInput(event);
			return decision;
		}

		// Recheck the authoritative policy before accepting cached or in-flight verdicts.
		try {
			for (let attempt = 0; attempt < 3; attempt++) {
				const { policy, instruction } = await evaluationPolicy(ctx, toolName);
				const context = evaluatorContext(input, ctx.cwd);
				if (instruction) context.instructions.push(instruction);
				const effort = config.evaluator.reasoningEffort;
				const chat = config.evaluator.backend === "jev" ? await ensureSmallModel(ctx, { signal: ctx.signal }) : undefined;
				if (config.evaluator.backend === "jev" && !chat) {
					return softReject(ctx, toolName, rawInput, input, "Jev requires an authenticated chat model; configure /small-model", true);
				}
				const evaluator = evaluatorLabel(chat);
				if (evaluator !== evaluatorLabel()) {
					return softReject(ctx, toolName, rawInput, input, "small model selection changed or could not be saved; configure /small-model and retry", true);
				}
				if (cachedEvaluatorIdentity !== evaluator) {
					evaluatorCache.clear();
					cachedEvaluatorIdentity = evaluator;
				}
				let result = config.evaluator.memoize ? evaluatorCache.get(input, context.instructions, policy) : undefined;
				const cached = !!result;
				let evaluated: { model: { provider: string; id: string }; result: EvaluationResult } | undefined;
				if (!result) {
					ctx.ui.setStatus(AUTO_APPROVE_EVAL_STATUS_KEY, ctx.ui.theme.fg("muted", "[evaluating…]"));
					try {
						evaluated = await evaluateWithBackend(ctx, toolName, rawInput, context.instructions, policy, chat);
					} finally {
						ctx.ui.setStatus(AUTO_APPROVE_EVAL_STATUS_KEY, undefined);
					}
					if (!evaluated) return softReject(ctx, toolName, rawInput, input, "no evaluator model available", true);
					result = evaluated.result;
				}
				// The final authoritative read is the authorization boundary, even if its RPC response is buffered.
				const current = await evaluationPolicy(ctx, toolName);
				if (current.instruction !== instruction || current.policy.revision !== policy.revision || current.policy.text !== policy.text ||
					config.evaluator.reasoningEffort !== effort || evaluatorLabel() !== evaluator) {
					if (evaluated) {
						logEvaluation(ctx, "discarded", { toolName, rawInput, context, policy, effort, ...evaluated });
					}
					continue;
				}
				if (evaluated) logEvaluation(ctx, "accepted", { toolName, rawInput, context, policy, effort, ...evaluated });
				if (!cached && config.evaluator.memoize) {
					const entry = evaluatorCache.remember(input, result, context.instructions, policy);
					if (entry) pi.appendEntry(EVALUATOR_CACHE_ENTRY, { ...entry, effort, evaluator });
				}
				if (result.decision === "allow") {
					record("evaluatorAllows", ctx);
					return undefined;
				}
				const failed = result.cacheable === false;
				return softReject(ctx, toolName, rawInput, input,
					failed ? result.reason : `evaluator requested review — ${result.reason}`, failed);
			}
			return softReject(ctx, toolName, rawInput, input, "session policy kept changing during evaluation; retry", true);
		} catch (error) {
			return softReject(ctx, toolName, rawInput, input, error instanceof Error ? error.message : String(error), true);
		}
	});

	/** `/auto test` target: a registered tool followed by a JSON object, else a bash command. */
	function parseTestCall(text: string): { toolName: string; input: Record<string, unknown> } | string {
		const match = /^(\S+)\s+(\{[\s\S]*\})$/.exec(text);
		if (!match || !pi.getAllTools().some((tool) => tool.name === match[1])) {
			return { toolName: "bash", input: { command: text } };
		}
		try {
			const input: unknown = JSON.parse(match[2]);
			if (input && typeof input === "object" && !Array.isArray(input)) {
				return { toolName: match[1], input: input as Record<string, unknown> };
			}
		} catch {
			// Reported below.
		}
		return `auto-approve: invalid JSON arguments for ${match[1]}`;
	}

	if (!worker) pi.registerCommand("auto", {
		getArgumentCompletions: prefix => completeWord(prefix, words => {
			switch (words.join(" ")) {
				case "": return [...MODES, ["guidance", "Manage session guidance"], ["effort", "Evaluator reasoning effort"],
					["evaluator", "Choose evaluator backend"], ["stats", "Show statistics"], ["test", "Evaluate a command or tool call"]];
				case "effort": return EFFORTS;
				case "evaluator": return BACKENDS;
				case "guidance": return ["clear", "save", "load", "delete"];
				case "guidance load":
				case "guidance delete":
					try { return listGuidancePresets(); } catch { return []; }
				default: return [];
			}
		}),
		description: "Auto-approval: /auto [manual|auto|yolo|guidance [clear|save <name>|load [name]|delete <name>]|effort [low|medium|high]|evaluator [chat|jev]|stats|test <cmd>]",
		handler: async (args, ctx) => {
			const trimmed = (args ?? "").trim();

			if (trimmed === "") {
				const small = loadSmallModel();
				const evalModel =
					small.provider && small.model
						? `${small.provider}/${small.model}`
						: "(not set — pick one with /small-model)";
				ctx.ui.notify(
					`Auto-approve\n  mode: ${modeLabel(mode)}\n  evaluator: ${config.evaluator.backend === "jev" ? evaluatorLabel() : `chat (${evalModel})`}\n  evaluator effort: ${config.evaluator.reasoningEffort}\n  allow: ${config.allow.length} rule(s), deny: ${config.deny.length} rule(s), context: ${config.context.length} rule(s)\n  writeRoots: ${["<cwd>", ...config.writeRoots].join(", ")}\n  readRoots: ${["<cwd>", "<writeRoots>", skillsDir, ...installReadRoots, ...config.readRoots].join(", ")}`,
					"info",
				);
				return;
			}

			if (isMode(trimmed)) {
				setMode(trimmed, ctx);
				return;
			}

			if (trimmed === "guidance" || trimmed.startsWith("guidance ")) {
				const match = /^guidance(?: (clear|save|load|delete)(?: ([^\s]+))?)?$/.exec(trimmed);
				const action = match?.[1];
				const name = match?.[2] ?? (action === "save" ? lastUsedPreset : undefined);
				if (!match || ((action === "save" || action === "delete") && !name) || (action === "clear" && name)) {
					ctx.ui.notify("Usage: /auto guidance [clear|save <name>|load [name]|delete <name>]", "warning");
					return;
				}
				if (!ctx.hasUI) {
					ctx.ui.notify("Session guidance requires a user UI", "warning");
					return;
				}
				await approvalQueue.select(async (signal) => {
					const dialogCtx = { ...ctx, signal };
					try {
						const check = guidanceGuard(dialogCtx);
						if (name) validatePresetName(name);
						if (!action || action === "load") {
							const edit = await collectGuidance(dialogCtx, signal, check, action === "load" ? { name } : undefined);
							if (edit) await applyInDialog(edit, dialogCtx, check);
						} else if (action === "delete") {
							if (await ctx.ui.confirm(tagApprovalTitle(`Delete guidance preset ${name}?`), "Active session guidance will not change.", { signal })) {
								check();
								deleteGuidancePreset(name!);
								ctx.ui.notify(`Deleted guidance preset ${name}`, "info");
							}
						} else {
							const current = await exchangeGuidance({ action: "get" }, dialogCtx);
							check();
							if (action === "save") {
								if (!current.text.trim()) throw new Error("Cannot save empty guidance as a preset");
								if (listGuidancePresets().includes(name!) && !await ctx.ui.confirm(tagApprovalTitle(`Overwrite guidance preset ${name}?`), "Replace the saved preset with current session guidance.", { signal })) return undefined;
								check();
								saveGuidancePreset(name!, { text: current.text, grants });
								lastUsedPreset = name;
								ctx.ui.notify(`Saved guidance preset ${name}`, "info");
							} else {
								await applyInDialog({ action: "set", text: "", expectedRevision: current.revision }, dialogCtx, check);
							}
						}
					} catch (error) {
						guidanceWarning(dialogCtx, error);
					}
					return undefined;
				}, ctx.signal);
				return;
			}

			if (trimmed === "effort" || trimmed.startsWith("effort ")) {
				const requested = trimmed.slice("effort".length).trim();
				if (requested && !isEffort(requested)) {
					ctx.ui.notify("Usage: /auto effort [low|medium|high]", "warning");
					return;
				}
				if (!requested && !ctx.hasUI) {
					ctx.ui.notify("Usage: /auto effort [low|medium|high]", "warning");
					return;
				}
				const effort = requested || await ctx.ui.select(
					`Evaluator effort (current: ${config.evaluator.reasoningEffort}):`, EFFORTS,
				);
				if (isEffort(effort)) setEffort(effort, ctx);
				return;
			}

			if (trimmed === "evaluator" || trimmed.startsWith("evaluator ")) {
				const requested = trimmed.slice("evaluator".length).trim();
				if (requested && !isBackend(requested)) {
					ctx.ui.notify("Usage: /auto evaluator [chat|jev]", "warning");
					return;
				}
				if (!requested && !ctx.hasUI) {
					ctx.ui.notify("Usage: /auto evaluator [chat|jev]", "warning");
					return;
				}
				const choice = requested || await ctx.ui.select(
					`Evaluator backend (current: ${config.evaluator.backend}):`,
					["Chat model (managed by /small-model)", "Jev + small model"],
				);
				const backend = requested || (choice?.startsWith("Jev") ? "jev" : choice ? "chat" : undefined);
				if (!isBackend(backend)) return;
				if (backend === "chat") {
					setBackend(backend, ctx);
					return;
				}
				const available = [
					{ provider: "typesafe", model: "jev-latest" },
					{ provider: "cloudflare-workers-ai", model: "typesafe/jev" },
				].map((entry) => entry.provider === config.evaluator.jev.provider &&
					ctx.modelRegistry.findOfType("classifier", entry.provider, config.evaluator.jev.model)
					? { ...config.evaluator.jev } : entry)
					.filter(({ provider, model }) => ctx.modelRegistry.findOfType("classifier", provider, model) &&
						ctx.modelRegistry.getProviderAuthStatus(provider).configured);
				if (!available.length) {
					ctx.ui.notify("Auto-approve: no authenticated Jev provider available; run /login typesafe or /login cloudflare-workers-ai (also configure CLOUDFLARE_ACCOUNT_ID)", "warning");
					return;
				}
				let selected = available.length === 1 ? available[0] : undefined;
				if (!selected) {
					if (!ctx.hasUI) {
						ctx.ui.notify("Auto-approve: multiple Jev providers available; configure evaluator.jev.provider and evaluator.jev.model, or run /auto evaluator with a UI", "warning");
						return;
					}
					const labels = available.map(({ provider, model }) => `${provider} (${model})`);
					const providerChoice = await ctx.ui.select("Jev provider:", labels);
					selected = available.find((_, index) => labels[index] === providerChoice);
				}
				if (selected) {
					if (!await ensureSmallModel(ctx, { signal: ctx.signal })) {
						ctx.ui.notify("Auto-approve: Jev requires an authenticated chat model; configure /small-model", "warning");
						return;
					}
					setBackend(backend, ctx, selected);
				}
				return;
			}

			if (trimmed === "stats") {
				ctx.ui.notify(
					`Auto-approve stats\n  evaluator allows: ${stats.evaluatorAllows}\n  soft rejections: ${stats.softRejections}\n  evaluator failures: ${stats.evaluatorFailures}\n  Jev chat fallbacks: ${stats.jevChatFallbacks}\n  escalations: ${stats.escalations}\n  human approvals: ${stats.humanApprovals}\n  human denials: ${stats.humanDenials}`,
					"info",
				);
				return;
			}

			if (trimmed === "test" || trimmed.startsWith("test ")) {
				const text = trimmed.slice(4).trim();
				if (!text) {
					ctx.ui.notify("Usage: /auto test <bash command> | /auto test <tool> <json object>", "warning");
					return;
				}
				const call = parseTestCall(text);
				if (typeof call === "string") {
					ctx.ui.notify(call, "warning");
					return;
				}
				let policy: ApprovalGuidance;
				try {
					policy = await exchangeGuidance({ action: "effective" }, ctx);
				} catch (error) {
					ctx.ui.notify(`Auto-approve: ${error instanceof Error ? error.message : error}`, "warning");
					return;
				}
				const instructions = evaluatorContext(buildMatchInput(call.toolName, call.input), ctx.cwd).instructions;
				ctx.ui.setStatus(AUTO_APPROVE_EVAL_STATUS_KEY, ctx.ui.theme.fg("muted", "[evaluating…]"));
				let evaluated: Awaited<ReturnType<typeof evaluateWithBackend>>;
				try {
					evaluated = await evaluateWithBackend(ctx, call.toolName, call.input, instructions, policy);
					const current = await exchangeGuidance({ action: "effective" }, ctx);
					if (current.revision !== policy.revision || current.text !== policy.text) {
						return ctx.ui.notify("Evaluator guidance changed. Retry /auto test.", "warning");
					}
				} catch (error) {
					return ctx.ui.notify(`Auto-approve: ${error instanceof Error ? error.message : error}`, "warning");
				} finally {
					ctx.ui.setStatus(AUTO_APPROVE_EVAL_STATUS_KEY, undefined);
				}
				if (!evaluated) {
					ctx.ui.notify("auto-approve: no evaluator model available", "warning");
					return;
				}
				ctx.ui.notify(`Evaluator verdict (${call.toolName}): ${evaluated.result.decision.toUpperCase()}\n${evaluated.result.reason}`, "info");
				return;
			}

			ctx.ui.notify(`Unknown: /auto ${trimmed}\nUse: manual | auto | yolo | guidance [clear|save <name>|load [name]|delete <name>] | effort [low|medium|high] | evaluator [chat|jev] | stats | test <cmd> | test <tool> <json>`, "warning");
		},
	});

	if (!worker) pi.registerShortcut(Key.ctrlAlt("a"), {
		description: "Cycle auto-approval mode (manual → auto → yolo)",
		handler: (ctx) => {
			const next = MODES[(MODES.indexOf(mode) + 1) % MODES.length];
			setMode(next, ctx);
		},
	});

	// Fence background usage synchronously at navigation start, before any await.
	pi.on("session_before_tree", (_event, ctx) => {
		usageLifecycle.startNavigation(ctx.sessionManager.getLeafId());
	});
	pi.on("session_before_switch", (_event, ctx) => {
		usageLifecycle.startNavigation(ctx.sessionManager.getLeafId());
	});
	pi.on("session_before_fork", (_event, ctx) => {
		usageLifecycle.startNavigation(ctx.sessionManager.getLeafId());
	});
	pi.on("turn_start", (_event, ctx) => {
		usageLifecycle.startTurn(ctx.sessionManager);
	});

	pi.on("session_shutdown", () => {
		usageLifecycle.shutdown();
		branchGeneration++;
		sessionId = undefined;
		workerError = "Bakery approval policy unavailable";
		resetApprovals();
		sandbox.stop();
	});

	pi.on("session_tree", (_event, ctx) => {
		usageLifecycle.completeNavigation();
		branchGeneration++;
		resetApprovals();
		restoreGuidance(ctx, true);
		evaluatorCache.clear();
		sandbox.setGrants(grants);
		updateStatus(ctx);
	});

	pi.on("session_start", async (_event, ctx) => {
		usageLifecycle.startSession();
		branchGeneration++;
		sessionId = ctx.sessionManager.getSessionId();
		resetApprovals();
		config = loadConfig({ seed: true, origin });

		// Restore persisted session state, then apply the CLI flag override if present.
		const entries = ctx.sessionManager.getEntries() as Array<{
			type: string;
			customType?: string;
			data?: { mode?: unknown; effort?: unknown; evaluator?: unknown; key?: unknown };
		}>;
		mode = config.defaultMode;
		restoreGuidance(ctx);
		lastUsedPreset = undefined;
		alwaysAllow.clear();
		humanDenied.clear();
		evaluatorCache.clear();
		stats = emptyStats();
		cachedEvaluatorIdentity = evaluatorLabel();
		for (const e of worker ? [] : entries) {
			if (e.type !== "custom") continue;
			const data = e.data as { mode?: unknown; effort?: unknown; evaluator?: unknown; key?: unknown } | undefined;
			if (e.customType === MODE_ENTRY && isMode(data?.mode)) mode = data.mode;
			if (e.customType === MEMO_ENTRY && typeof data?.key === "string") alwaysAllow.add(data.key);
			if (e.customType === HUMAN_DENY_ENTRY && typeof data?.key === "string") humanDenied.add(data.key);
			if (e.customType === EVALUATOR_CACHE_ENTRY && data?.effort === config.evaluator.reasoningEffort &&
				data.evaluator === evaluatorLabel()) {
				evaluatorCache.restore(e.data);
			}
			if (e.customType === STATS_ENTRY) stats = restoredStats(e.data) ?? stats;
		}
		const flag = pi.getFlag("auto");
		if (!worker && typeof flag === "string" && isMode(flag)) mode = flag;

		sandbox.start(ctx, config, grants);
		if (worker) {
			try {
				if (mode !== "auto") throw new Error("Bakery requires a valid auto-approve profile in auto mode");
				if (!await ensureSmallModel({ ...ctx, hasUI: false })) throw new Error("Bakery requires an authenticated /small-model evaluator");
				if (config.evaluator.backend === "jev") {
					const { provider, model } = config.evaluator.jev;
					if (!ctx.modelRegistry.findOfType("classifier", provider, model) || !ctx.modelRegistry.getProviderAuthStatus(provider).configured) {
						throw new Error(`Bakery Jev evaluator unavailable: ${provider}/${model}`);
					}
				}
				await sandbox.checkReady?.();
				workerError = undefined;
			} catch (error) {
				workerError = `Bakery approval policy unavailable: ${error instanceof Error ? error.message : error}`;
				ctx.ui.notify(workerError, "error");
			}
		}
		updateStatus(ctx);
	});
}
