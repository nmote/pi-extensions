import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getAgentDir, loadSkillsFromDir, SettingsManager, type ExtensionContext, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { appendAgentConfig, loadAgentConfig } from "../../agent-config/index.ts";
import { agentConfigPaths } from "../../agent-config/config.ts";
import { protectsBacklog } from "../../auto-approve/backlog-protection.ts";
import { loadConfig } from "../../auto-approve/config.ts";
import { buildMatchInput, exactCallSignature, matchesAnyDeny } from "../../auto-approve/rules.ts";
import { ESCALATION_CHOICES, formatToolCallPreview, parseGuidanceRequest, type ApprovalGuidance, type GuidanceRequest } from "../../shared/approval-guidance.ts";
import type { AutoApproveStat } from "../../shared/subagent-protocol.ts";
import {
	AcpClient, findConfigOption, outcomeForOptionId, findVibeAcpCommand, selectOptionValues,
	type AcpConfigOption, type AcpPermissionRequest,
} from "./acp.ts";
import { resolveVibeThinkingLevel, type ResolvedSubagentTask } from "./agents.ts";
import {
	addUsage, compactPreview, createChildEnvironment, emptyUsage, MAX_ACTIVITY_ITEMS, usageDifference,
	verifyCanonicalDirectories, type FailureKind, type OperationHooks, type SubagentSnapshot,
} from "./manager.ts";
import { loadSubagentModels, type SubagentModelsConfig } from "./model-config.ts";
import { isInterrupted, needsRecovery } from "./status.ts";
import type { PersistedSubagentRun } from "./state.ts";
import { SUPERVISOR_SERVER_NAME, SUPERVISOR_REVIEW_TOOL, SupervisorMcpHost } from "./supervisor-mcp.ts";
import { SandboxLaunchRefused, supervisorHelperPath, vibeLaunchRoots, type SandboxAccess } from "./vibe-sandbox.ts";

export interface VibeInvocation { command: string; args?: string[] }

const authHint = "vibe-acp is not authenticated — run vibe --setup or set MISTRAL_API_KEY";
const errorCode = (error: unknown) => error instanceof Error && "code" in error ? error.code : undefined;
const isAuthError = (error: unknown) => errorCode(error) === -32000 || errorCode(error) === -31002;
const singleLine = (message: string) => message.replace(/[\r\n\u2028\u2029]+/g, " ").slice(0, 500);
const record = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown) => typeof value === "string" ? value : undefined;
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const modelAliases = (config: AcpConfigOption[] | undefined) => selectOptionValues(findConfigOption(config, { category: "model" }));

export function normalizeVibeCall(name: string, input: Record<string, unknown>): { tool: string; input: Record<string, unknown> } {
	const tool = name.replace(/^file_system\./, "");
	return {
		tool: tool === "read_file" ? "read" : tool === "write_file" ? "write" : tool === "glob" ? "find" : tool,
		input: typeof input.file_path === "string" && input.path === undefined ? { ...input, path: input.file_path } : input,
	};
}

/**
 * Pins the supervisor MCP review tool to permission "always" through Vibe's environment
 * config layer (VIBE_* env vars with "__" nesting). That layer outranks the user
 * and project TOML, so every pi-launched vibe-acp gets the escalation tool
 * ungated without mutating ~/.vibe/config.toml. Verified against vibe 3.1.4:
 * VIBE_TOOLS__PI-SUPERVISOR_REQUEST_HUMAN_REVIEW__PERMISSION=always parses to
 * tools["pi-supervisor_request_human_review"].permission = "always".
 */
export function supervisorToolPermissionEnv(): Record<string, string> {
	const tool = `${SUPERVISOR_SERVER_NAME}_${SUPERVISOR_REVIEW_TOOL}`.toUpperCase();
	return { [`VIBE_TOOLS__${tool}__PERMISSION`]: "always" };
}

// Vibe scans every immediate child, including ones Pi ignores.
function isSharedSkillRoot(dir: string): boolean {
	try {
		const files = readdirSync(dir).map((name) => join(dir, name, "SKILL.md")).filter((file) => existsSync(file));
		if (!files.length) return false;
		const { skills } = loadSkillsFromDir({ dir, source: "user" });
		const visible = new Set(skills.map((skill) => skill.filePath));
		return files.every((file) => visible.has(file));
	} catch {
		return false;
	}
}

/** Global skill roots safe to forward via VIBE_SKILL_PATHS: project settings never promoted, Pi exclusions never dropped. */
function sharedSkillRoots(cwd: string): string[] {
	const dir = getAgentDir();
	const { skills } = SettingsManager.create(cwd, dir, { projectTrusted: false }).getGlobalSettings();
	if (!skills?.length || !skills.every((path) => path && !/^[!+-]|[*?]/.test(path))) return [];
	const roots = skills.map((path) => path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(dir, path));
	return roots.filter(isSharedSkillRoot);
}

function vibeEnvironment(id: string, token: string, cwd: string): NodeJS.ProcessEnv {
	const env = createChildEnvironment(id, token, cwd);
	if (env.VIBE_SKILL_PATHS === undefined) {
		const shared = sharedSkillRoots(cwd);
		if (shared.length) env.VIBE_SKILL_PATHS = JSON.stringify(shared);
	}
	for (const key of Object.keys(env)) if (key.startsWith("VIBE_ACP_LOG")) delete env[key];
	env.VIBE_ACP_LOGGING_ENABLED = "0";
	Object.assign(env, supervisorToolPermissionEnv());
	return env;
}

/**
 * Hardcoded mapping from Vibe model aliases (as advertised by vibe-acp 3.1.4) to pi
 * model-registry ids, used for pi-side notional pricing. Update this map when vibe's
 * model catalog changes.
 */
export const VIBE_TO_PI_MODEL: ReadonlyMap<string, string> = new Map([
	["mistral-large-4-0", "mistral-large-4"],
	["mistral-5-0-flash", "mistral-5-flash"],
	["mistral-medium-latest", "mistral-medium-latest"],
	["zai-glm-5-3", "zai-glm-5-3"],
	["zai-glm-5-3-flash", "zai-glm-5-3-flash"],
	["deepseek-v4-1-flash-1017", "deepseek-v4-1-flash-1017"],
]);

/**
 * Resolves pi-side per-million-token prices for a Vibe model alias via VIBE_TO_PI_MODEL.
 * Aliases missing from the map (e.g. newly advertised ones) have no prices until the
 * map is updated.
 */
export function resolveVibeModelPrices(alias: string, registry: ModelRegistry | undefined): { input: number; output: number; cacheRead: number } | undefined {
	const piId = VIBE_TO_PI_MODEL.get(alias);
	if (!registry || !piId) return undefined;
	const model = registry.getModelsOfType("chat").find((m) => m.id === piId);
	if (!model) return undefined;
	return { input: model.cost.input, output: model.cost.output, cacheRead: model.cost.cacheRead };
}

/**
 * Notional USD for a token delta when ACP reports no cost. Vibe sends cost over ACP only
 * when its computed session_cost > 0, which is 0 for allowance-covered models (price 0);
 * pi falls back to its own registry prices for the current model alias.
 */
export function notionalCost(alias: string, registry: ModelRegistry | undefined, promptDelta: number, outputDelta: number, cacheReadDelta: number): number {
	const prices = resolveVibeModelPrices(alias, registry);
	if (!prices) return 0;
	// Vibe's prompt token count includes cached reads.
	const uncachedInput = Math.max(0, promptDelta - cacheReadDelta);
	return (uncachedInput * prices.input + outputDelta * prices.output + cacheReadDelta * prices.cacheRead) / 1_000_000;
}

export async function probeVibeAliases(cwd: string, invocation?: VibeInvocation, signal?: AbortSignal, access?: SandboxAccess): Promise<string[]> {
	const { command, args } = invocation ?? { command: findVibeAcpCommand() };
	if (!command) return [];
	const client = new AcpClient({
		command, args, cwd, env: vibeEnvironment(randomUUID(), randomUUID(), cwd), handlers: {}, maxStderrBytes: 0, access,
	});
	if (access) {
		client.launchRoots = vibeLaunchRoots({
			command, sharedSkillRoots: sharedSkillRoots(cwd), mcpHelperPath: supervisorHelperPath(),
		});
	}
	const stop = () => void client.stop();
	signal?.addEventListener("abort", stop, { once: true });
	try {
		await client.start();
		const values = modelAliases((await client.newSession({ cwd })).configOptions);
		if (!values.length) throw new Error("No model aliases advertised");
		return values;
	} catch (error) {
		if (error instanceof SandboxLaunchRefused) throw new Error(`Vibe discovery is blocked by the sandbox policy: ${error.message}`);
		throw new Error(isAuthError(error) ? authHint : "Could not read model aliases from vibe-acp. Check `vibe --setup`.");
	} finally {
		signal?.removeEventListener("abort", stop);
		await client.stop();
	}
}

export interface VibeCallVerdict {
	decision: "allow" | "reject";
	reason: string;
	/** "list" for allow/deny-list matches (recorded without a stat); "evaluator" for model verdicts. */
	source?: "list" | "evaluator";
	/** True when the evaluator could not produce a verdict (no model/classifier, uncacheable result). */
	evaluatorFailure?: boolean;
	/** True when the jev hybrid evaluator fell back to the chat model. */
	fallbackUsed?: boolean;
}

export type EvaluateVibeCall = (ctx: ExtensionContext, tool: string, rawInput: Record<string, unknown>) => Promise<VibeCallVerdict>;

interface VibeDependencies {
	resolveInvocation: () => VibeInvocation;
	loadPreferences?: () => SubagentModelsConfig;
	onApprovalRequest: (ctx: ExtensionContext, title: string, choices: string[]) => Promise<string | undefined>;
	onEvaluateCall?: EvaluateVibeCall;
	onStat?: (stat: AutoApproveStat, runId: string) => void;
	onGuidanceRequest?: (request: GuidanceRequest, ctx: ExtensionContext) => Promise<ApprovalGuidance>;
	/** Overrides the mirrored vibe program budget (tests); defaults to VIBE_PROGRAM_BUDGET_MS. */
	programBudgetMs?: number;
	/** Sandbox access; wraps model probing and task launches. */
	access?: SandboxAccess;
	onStateChange: () => void;
	onLiveCountChange: () => void;
}

/**
 * Mirrors vibe's hardcoded run_typescript program budget (max_elapsed_ms = 60_000,
 * hardcoded in vibe 3.1.4). MCP tool calls only run inside such a program, so an
 * escalation call dies at this age; pi dismisses its escalation dialog at the same
 * age since a later answer could no longer reach the agent.
 */
export const VIBE_PROGRAM_BUDGET_MS = 60_000;

type Connection = {
	client: AcpClient;
	host: SupervisorMcpHost;
	lifetime: AbortController;
	config?: AcpConfigOption[];
	captureInitialThinking: boolean;
	initialThinking?: string;
	replaying: boolean;
	exited?: boolean;
	acceptingUsage?: boolean;
	prompt?: ReturnType<AcpClient["prompt"]>;
};
type ToolCall = { title?: string; name?: string; rawInput?: Record<string, unknown>; locations?: unknown };
type RejectedCall = {
	requestId: number | string;
	tool: string;
	rawInput?: Record<string, unknown>;
	reason: "policy" | "user" | "dismissed" | "evaluator";
};

function isDenied(cwd: string, tool: string, rawInput?: Record<string, unknown>): boolean {
	const normalized = normalizeVibeCall(tool, rawInput ?? {});
	return protectsBacklog(normalized.tool, normalized.input, cwd) || matchesAnyDeny(loadConfig().deny, buildMatchInput(normalized.tool, normalized.input));
}

export class VibeRun {
	readonly token = randomUUID();
	private readonly state: SubagentSnapshot;
	private accountedUsage = emptyUsage();
	private hooks?: OperationHooks;
	private taskLifetime = new AbortController();
	private connection?: Connection;
	private stopping?: Promise<void>;
	private vibeSessionId?: string;
	private sendSupervision = false;
	private checkpoint?: (snapshot: SubagentSnapshot) => void;
	private readonly toolCalls = new Map<string, ToolCall>();
	private readonly rejections: RejectedCall[] = [];
	private readonly allowOnce = new Set<string>();
	private readonly pendingReviews = new Map<string, Promise<string>>();
	private messageId?: string;

	constructor(
		readonly id: string,
		private readonly task: ResolvedSubagentTask,
		private readonly parentCwd: string,
		private readonly deps: VibeDependencies,
		saved?: PersistedSubagentRun,
	) {
		const now = Date.now();
		this.state = saved ? structuredClone(saved.snapshot) : {
			id, task: task.task, taskNumber: 1, cwd: task.cwd,
			model: task.model, thinkingLevel: task.thinkingLevel, status: "starting", phase: "launching vibe-acp",
			startedAt: now, updatedAt: now, activity: [{ at: now, message: "launching vibe-acp" }],
			usage: emptyUsage(), totalUsage: emptyUsage(),
		};
		this.state.backend = "vibe";
		if (saved) {
			this.vibeSessionId = saved.vibeSessionId;
			this.accountedUsage = structuredClone(saved.accountedUsage);
			if (this.state.status === "starting" || this.state.status === "running") {
				this.state.status = "idle";
				this.state.failureKind = "aborted";
				this.state.taskEndedAt ??= this.state.updatedAt;
				this.phase("interrupted; continue explicitly to recover");
			}
		}
	}

	get displayName(): string { return `Subagent ${this.id} in ${this.task.cwd}`; }

	/** Forwards an auto-approve stat to the parent's counter, mirroring pi-backend stat semantics. */
	private reportStat(stat: AutoApproveStat): void {
		this.deps.onStat?.(stat, this.id);
	}

	/**
	 * The task system prompt plus the global agent config (AGENT_CONFIG.md) that the
	 * main agent receives via the agent-config extension, so vibe-acp sessions get the
	 * same <global_user_instructions> context. Pi children get it themselves through
	 * their own agent-config extension instance; vibe children only receive what we send.
	 */
	private effectiveSystemPrompt(): string {
		const state = loadAgentConfig(agentConfigPaths(), homedir());
		return appendAgentConfig(this.task.systemPrompt, state) ?? this.task.systemPrompt;
	}
	isLive(): boolean { return !["failed", "cancelled", "completed"].includes(this.state.status); }
	setHooks(hooks: OperationHooks | undefined): void {
		this.hooks = hooks;
	}

	private sessionCtx?: ExtensionContext;

	snapshot(includeOutput = true): SubagentSnapshot {
		const snapshot = { ...this.state, recoverable: this.isRecoverable() };
		if (!includeOutput) delete snapshot.output;
		return structuredClone(snapshot);
	}

	persistedState(): PersistedSubagentRun {
		// ACP replay retains the conversation; do not duplicate agent payloads in the state entry.
		const snapshot = this.snapshot(false);
		snapshot.activity = snapshot.activity.map((entry) => /^(running|finished|failed) /.test(entry.message)
			? { ...entry, message: "tool activity" } : entry);
		if (/^(running|finished|failed) /.test(snapshot.phase)) snapshot.phase = "tool activity";
		return {
			snapshot, task: structuredClone(this.task), parentCwd: this.parentCwd,
			sessionId: this.id, sessionDir: "(vibe-acp)", vibeSessionId: this.vibeSessionId,
			accountedUsage: structuredClone(this.accountedUsage),
		};
	}

	isActive(): boolean { return this.checkpoint !== undefined; }

	transferUsage(transfer: (delta: ReturnType<typeof emptyUsage>) => boolean | void): void {
		const previous = this.accountedUsage;
		this.accountedUsage = structuredClone(this.state.totalUsage);
		let accepted = false;
		try { accepted = transfer(usageDifference(this.state.totalUsage, previous)) !== false; }
		finally { if (!accepted) this.accountedUsage = previous; }
	}

	consumeUsage() {
		let delta = emptyUsage();
		this.transferUsage((usage) => { delta = usage; });
		this.deps.onStateChange();
		return delta;
	}

	private isRecoverable(): boolean {
		return !!this.vibeSessionId && needsRecovery(this.state.status, this.state.failureKind)
			&& !["protocol", "policy"].includes(this.state.failureKind ?? "");
	}

	assertCanContinue(): void {
		const { status, failureKind } = this.state;
		const ready = status === "idle" && !isInterrupted(status, failureKind);
		if (this.stopping || this.checkpoint || (!ready && !this.isRecoverable())) {
			throw new Error(`Subagent ${this.id} cannot accept a task while ${this.state.status}`);
		}
	}

	start(): Promise<SubagentSnapshot> { return this.begin(); }

	continue(task: string, getAutoApproveMode: () => string, hooks: OperationHooks): Promise<SubagentSnapshot> {
		this.assertCanContinue();
		this.setHooks(hooks);
		const previousFailure = this.state.failureKind
			? { message: this.state.error ?? "Inspect existing state before repeating work.", kind: this.state.failureKind } : undefined;
		Object.assign(this.state, {
			task: task.trim(), taskNumber: this.state.taskNumber + 1, startedAt: Date.now(), taskEndedAt: undefined,
			output: undefined,
			error: undefined, failureKind: undefined, previousFailure, usage: emptyUsage(),
		});
		return this.begin(previousFailure ? `\n\nPrevious run interrupted (${previousFailure.kind}): ${previousFailure.message}` : "", getAutoApproveMode);
	}

	private begin(suffix = "", getAutoApproveMode?: () => string): Promise<SubagentSnapshot> {
		const checkpoint = this.arm();
		this.taskLifetime = new AbortController();
		const ctx = this.hooks?.ctx;
		this.sessionCtx = ctx && { ...ctx, signal: ctx.signal
			? AbortSignal.any([ctx.signal, this.taskLifetime.signal]) : this.taskLifetime.signal };
		this.state.status = "running";
		this.phase(this.connection ? "preparing task" : "launching vibe-acp");
		this.deps.onLiveCountChange();
		this.toolCalls.clear();
		this.messageId = undefined;
		const signal = this.taskLifetime.signal;
		try {
			this.hooks?.onStart?.(this.snapshot());
			void Promise.resolve().then(() => this.runPrompt(signal, suffix, getAutoApproveMode));
		} catch (error) { void this.fail(String(error), "process"); }
		return checkpoint;
	}

	private async runPrompt(signal: AbortSignal, suffix: string, getAutoApproveMode?: () => string): Promise<void> {
		if (signal.aborted || this.stopping || this.state.status !== "running") return;
		let conn = this.connection;
		try {
			if (getAutoApproveMode) {
				this.task.thinkingLevel = resolveVibeThinkingLevel(this.task, (this.deps.loadPreferences ?? loadSubagentModels)());
				this.task.autoApproveMode = getAutoApproveMode();
				this.state.thinkingLevel = this.task.thinkingLevel;
			}
			if (!conn) conn = await this.connect();
			else {
				await verifyCanonicalDirectories([this.parentCwd, this.task.cwd], this.parentCwd);
				await this.verifyLaunchPolicy(conn);
			}
			if (!this.active(conn)) return;
			await this.applyConfig(conn);
			if (!this.active(conn)) return;
			// ACP configuration awaited above; recheck the policy immediately before prompting.
			await this.verifyLaunchPolicy(conn);
			if (!this.active(conn)) return;
			const prompt = `Task: ${this.state.task}${suffix}`;
			const supervision = this.sendSupervision ? `\n\nSupervisor instructions:\n${this.effectiveSystemPrompt()}` : "";
			this.phase("model thinking");
			conn.acceptingUsage = true;
			conn.prompt = conn.client.prompt(this.vibeSessionId!, prompt + supervision).then((result) => {
				this.updateUsage(record(result.usage));
				return result;
			});
			this.sendSupervision = false;
			const result = await conn.prompt;
			if (!this.active(conn)) return;
			conn.prompt = undefined;
			conn.acceptingUsage = false;
			switch (result.stopReason) {
				case "end_turn": {
					const finish = () => this.finish("idle", "task complete; idle");
					if (conn.exited) await this.stop(finish);
					else finish();
					break;
				}
				case "cancelled":
					await this.cancel();
					break;
				case "max_tokens": case "max_turn_requests": case "refusal":
					await this.fail(`vibe-acp stopped: ${result.stopReason}`, "provider");
					break;
				default:
					await this.fail("vibe-acp returned an unknown stop reason", "protocol");
			}
		} catch (error) {
			if (signal.aborted || !this.checkpoint || this.stopping || (conn && !this.active(conn))) return;
			if (error instanceof VibeFailure) await this.fail(error.message, error.kind);
			else if (isAuthError(error)) await this.fail(authHint, "provider");
			else await this.fail("vibe-acp request failed", error instanceof Error && "code" in error ? "provider" : "process");
		}
	}

	private active(conn: Connection): boolean { return this.connection === conn && !this.stopping && !conn.lifetime.signal.aborted; }

	/** A live Vibe process keeps its launch-time policy; refuse continuation when the generation moved on. */
	private async verifyLaunchPolicy(conn: Connection): Promise<void> {
		const access = this.deps.access;
		if (!access) return;
		const launched = conn.client.launchGeneration;
		const current = await access.generation();
		if (launched === undefined || launched !== current) {
			throw new VibeFailure("Sandbox policy changed since this Vibe process launched; stale continuation is refused. Cancel and respawn the subagent under the current policy.", "policy");
		}
	}

	private async connect(): Promise<Connection> {
		let invocation: VibeInvocation;
		try { invocation = this.deps.resolveInvocation(); }
		catch { throw new VibeFailure("Install Mistral Vibe and ensure vibe-acp is on PATH.", "process"); }
		const cwd = this.task.cwd;
		const lifetime = new AbortController();
		const host = new SupervisorMcpHost({
			requestHumanReview: (args) => this.requestHumanReview(conn, args),
		});
		const childEnv = vibeEnvironment(this.id, this.token, cwd);
		const client = new AcpClient({
			...invocation, cwd, env: childEnv, maxStderrBytes: 0, access: this.deps.access,
			handlers: {
				onUpdate: ({ sessionId, update }) => {
					if (this.connection === conn && (!this.vibeSessionId || this.vibeSessionId === sessionId)) this.onUpdate(conn, update);
				},
				onPermissionRequest: (req) => this.onPermissionRequest(conn, req),
				// Outstanding requests report their own errors.
				onExit: () => {
					conn.exited = true;
					if (this.active(conn) && this.state.status === "idle") {
						void this.fail("vibe-acp exited unexpectedly", "process");
					}
				},
			},
		});
		const conn: Connection = { client, host, lifetime, replaying: !!this.vibeSessionId, captureInitialThinking: !this.vibeSessionId };
		this.connection = conn;
		await verifyCanonicalDirectories([this.parentCwd, cwd], this.parentCwd);
		if (!this.active(conn)) return conn;
		const { socketPath, token } = await host.start();
		if (!this.active(conn)) return conn;
		// The supervisor MCP server is declared via the env config layer, not session/new
		// params: session-passed servers land in Vibe's overrides layer, which outranks the
		// env layer per name and would reset tool_timeout_sec to the 60s default.
		// childEnv is read by spawn() when client.start() runs below.
		Object.assign(childEnv, host.mcpServerConfigEnv(socketPath, token));
		if (this.deps.access) {
			client.launchRoots = vibeLaunchRoots({
				command: invocation.command,
				sharedSkillRoots: sharedSkillRoots(cwd),
				socketPath,
				mcpHelperPath: supervisorHelperPath(),
			});
		}
		let caps;
		try { caps = (await client.start()).agentCapabilities; }
		catch (error) {
			if (error instanceof Error && error.message.startsWith("Incompatible ACP protocol version")) {
				throw new VibeFailure("vibe-acp does not support ACP v1; update vibe-acp.", "protocol");
			}
			if (error instanceof SandboxLaunchRefused) {
				throw new VibeFailure(`Vibe launch refused by the sandbox policy: ${error.message}`, "policy");
			}
			throw error;
		}
		if (!this.active(conn)) return conn;
		const append = caps?.sessionCapabilities?.systemPrompt;
		if (this.vibeSessionId && !caps?.loadSession) throw new VibeFailure("vibe-acp does not support loading sessions", "protocol");
		const loading = this.vibeSessionId;
		let session;
		try {
			session = loading
				? await client.loadSession({ sessionId: loading, cwd })
				: await client.newSession({ cwd, systemPrompt: append
					? { mode: "append", content: [{ type: "text", text: this.effectiveSystemPrompt() }] } : undefined });
		} catch (error) {
			if (loading && error instanceof Error && errorCode(error) === -32602 && /session not found/i.test(error.message)) {
				throw new VibeFailure("saved vibe session is missing; this run cannot be resumed", "policy");
			}
			throw error;
		}
		if (!this.active(conn)) return conn;
		if (!session.sessionId) throw new VibeFailure("vibe-acp did not return a session ID", "protocol");
		// Loaded sessions can contain stale supervision instructions.
		this.sendSupervision = !!loading || !append;
		this.vibeSessionId = session.sessionId;
		conn.config = session.configOptions;
		conn.replaying = false;
		this.deps.onStateChange();
		return conn;
	}

	private async applyConfig(conn: Connection): Promise<void> {
		const set = async (option: AcpConfigOption, value: string) => {
			if (this.active(conn)) conn.config = await conn.client.setConfigOption(this.vibeSessionId!, option.id, value);
		};
		const mode = findConfigOption(conn.config, { category: "mode" });
		if (!mode || !selectOptionValues(mode).includes("ask")) {
			throw new VibeFailure("vibe-acp does not advertise ask mode; parent approvals cannot be enforced", "policy");
		}
		await set(mode, "ask");
		if (findConfigOption(conn.config, { category: "mode" })?.currentValue !== "ask") {
			throw new VibeFailure("vibe-acp did not enter ask mode; parent approvals cannot be enforced", "policy");
		}
		const model = findConfigOption(conn.config, { category: "model" });
		const alias = this.task.vibeModel;
		const aliases = modelAliases(conn.config);
		if (!alias) throw new VibeFailure("Expected a vibe/<alias> model", "provider");
		if (!model || !aliases.includes(alias)) {
			throw new VibeFailure(`Unknown vibe model alias "${alias}". Advertised by vibe-acp: ${aliases.join(", ") || "none"}`, "provider");
		}
		if (model.currentValue !== alias || this.state.taskNumber === 1) await set(model, alias);
		const thinking = findConfigOption(conn.config, { id: "thinking", category: "thought_level" });
		if (conn.captureInitialThinking) {
			conn.initialThinking = text(thinking?.currentValue);
			conn.captureInitialThinking = false;
		}
		const effort = this.task.thinkingLevel === "minimal" ? "low" : this.task.thinkingLevel;
		if (!effort) {
			if (thinking && conn.initialThinking !== undefined && thinking.currentValue !== conn.initialThinking) {
				await set(thinking, conn.initialThinking);
			}
			return;
		}
		const levels = selectOptionValues(thinking);
		if (!thinking || !levels.includes(effort)) {
			throw new VibeFailure(`Unknown vibe thinking level "${effort}". Advertised by vibe-acp: ${levels.join(", ") || "none"}`, "provider");
		}
		await set(thinking, effort);
	}

	private phase(phase: string): void {
		this.state.updatedAt = Date.now();
		if (this.state.phase !== phase) {
			this.state.phase = phase;
			this.state.activity.push({ at: this.state.updatedAt, message: phase });
			if (this.state.activity.length > MAX_ACTIVITY_ITEMS) this.state.activity.shift();
		}
		this.hooks?.onUpdate?.();
	}

	private arm(): Promise<SubagentSnapshot> {
		if (this.checkpoint) throw new Error(`Subagent ${this.id} already has a pending checkpoint`);
		return new Promise((resolve) => { this.checkpoint = resolve; });
	}

	private finish(status: "idle" | "cancelled" | "failed", phase: string, error?: string, kind?: FailureKind): void {
		Object.assign(this.state, { status, error, failureKind: kind, taskEndedAt: Date.now() });
		this.phase(phase);
		const checkpoint = this.checkpoint;
		const hooks = this.hooks;
		this.checkpoint = undefined;
		this.hooks = undefined;
		this.deps.onLiveCountChange();
		const snapshot = this.snapshot();
		try {
			if (checkpoint) hooks?.onEnd?.(snapshot);
			this.deps.onStateChange();
		} finally { checkpoint?.(snapshot); }
	}

	private fail(message: string, kind: FailureKind): Promise<void> {
		return this.stop(() => this.finish("failed", "task failed", singleLine(message), kind));
	}

	async cancel(): Promise<SubagentSnapshot> {
		if (!["cancelled", "failed", "completed"].includes(this.state.status)) {
			await this.stop(() => this.finish("cancelled", "cancelled", "Subagent cancelled", "aborted"));
		}
		return this.snapshot();
	}

	async suspend(): Promise<void> {
		await this.stop(() => {
			if (this.checkpoint) this.finish("idle", "interrupted; continue explicitly to recover", undefined, "aborted");
		});
	}

	private stop(finish: () => void): Promise<void> {
		if (this.stopping) return this.stopping;
		const conn = this.connection;
		this.stopping = Promise.resolve().then(async () => {
			try { if (conn) await this.closeConnection(conn); }
			finally {
				this.connection = undefined;
				this.stopping = undefined;
				finish();
			}
		});
		this.taskLifetime.abort();
		conn?.lifetime.abort();
		return this.stopping;
	}

	private async closeConnection(conn: Connection): Promise<void> {
		try {
			if (conn.prompt && this.vibeSessionId) {
				await conn.client.cancelSession(this.vibeSessionId).catch(() => {});
				if (conn.prompt) {
					let timer: ReturnType<typeof setTimeout> | undefined;
					try {
						await Promise.race([conn.prompt.catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, 500); })]);
					} finally { clearTimeout(timer); }
				}
			}
		} finally {
			await Promise.allSettled([conn.client.stop(), conn.host.stop(), conn.prompt]);
		}
	}

	private onUpdate(conn: Connection, update: Record<string, unknown>): void {
		const kind = update.sessionUpdate;
		if (kind === "usage_update") {
			const tokens = count(update.used), contextWindow = count(update.size);
			if (tokens !== undefined && contextWindow !== undefined) {
				this.state.contextUsage = { tokens, contextWindow, percent: contextWindow ? tokens / contextWindow * 100 : null };
			}
			if (!conn.replaying && conn.acceptingUsage) this.updateUsage(record(update._meta), count(record(update.cost)?.amount));
		}
		if (conn.replaying || !this.active(conn)) return;
		const id = text(update.toolCallId);
		let phase = this.state.phase;
		switch (kind) {
			case "agent_message_chunk": {
				const content = record(update.content);
				if (content?.type !== "text" || typeof content.text !== "string") break;
				const messageId = text(update.messageId) ?? text(record(update._meta)?.messageId);
				if (messageId !== undefined && messageId !== this.messageId) {
					this.state.output = "";
					this.messageId = messageId;
				}
				this.state.output = (this.state.output ?? "") + content.text;
				phase = "receiving response";
				break;
			}
			case "agent_thought_chunk": phase = "model thinking"; break;
			case "tool_call": case "tool_call_update": {
				if (!id) break;
				const previous = this.toolCalls.get(id);
				const call = {
					title: text(update.title) ?? previous?.title,
					name: text(record(update._meta)?.tool_name) ?? text(update.name) ?? previous?.name,
					rawInput: record(update.rawInput) ?? previous?.rawInput,
					locations: update.locations ?? previous?.locations,
				};
				this.toolCalls.set(id, call);
				const verb = update.status === "completed" ? "finished" : update.status === "failed" ? "failed" : "running";
				phase = `${verb} ${compactPreview(call.name ?? call.title) ?? "tool"}`;
				break;
			}
			case "plan": phase = "updated plan"; break;
			case "config_option_update":
				if (Array.isArray(update.configOptions)) conn.config = update.configOptions;
				break;
		}
		if (this.state.status !== "running") return;
		if (phase !== this.state.phase || kind === "usage_update") this.phase(phase);
		else this.state.updatedAt = Date.now();
	}

	private updateUsage(usage: Record<string, unknown> | undefined, cost?: number): void {
		if (!usage && cost === undefined) return;
		// ACP updates and prompt responses report cumulative session totals.
		const previous = this.state.totalUsage;
		const input = count(usage?.promptTokens ?? usage?.inputTokens ?? usage?.input_tokens) ?? previous.input;
		const output = count(usage?.completionTokens ?? usage?.outputTokens ?? usage?.output_tokens) ?? previous.output;
		const cacheRead = count(usage?.cachedTokens ?? usage?.cachedReadTokens ?? usage?.cached_read_tokens) ?? previous.cacheRead;
		const cacheWrite = count(usage?.cacheWriteTokens ?? usage?.cachedWriteTokens ?? usage?.cached_write_tokens) ?? previous.cacheWrite;
		// ACP-reported cost is cumulative; when absent (allowance-covered model), add the
		// notional cost of this token delta at pi's prices for the current model alias.
		const costTotal = cost ?? previous.cost.total + notionalCost(this.task.vibeModel ?? "", this.hooks?.ctx?.modelRegistry,
			Math.max(0, input - previous.input), Math.max(0, output - previous.output), Math.max(0, cacheRead - previous.cacheRead));
		const totals = {
			...previous, input, output, cacheRead, cacheWrite,
			totalTokens: count(usage?.totalTokens ?? usage?.total_tokens) ?? (input + output),
			cost: { ...previous.cost, total: costTotal },
		};
		const delta = usageDifference(totals, previous);
		addUsage(this.state.usage, delta);
		addUsage(this.state.totalUsage, delta);
	}

	private async onPermissionRequest(conn: Connection, req: AcpPermissionRequest) {
		if (!this.active(conn) || conn.replaying || !conn.prompt || req.sessionId !== this.vibeSessionId) return { outcome: "cancelled" } as const;
		const call = this.toolCalls.get(req.toolCallId);
		const tool = call?.name ?? "unknown";
		const rawInput = call?.rawInput;
		const reject = req.options.find((option) => option.kind === "reject_once") ?? req.options.find((option) => option.kind === "reject_always");
		const deny = (reason: RejectedCall["reason"]) => {
			this.rejections.push({ requestId: req.id, tool, rawInput: call?.name ? rawInput : undefined, reason });
			return outcomeForOptionId(req.options, reject?.optionId);
		};
		if (isDenied(this.task.cwd, tool, rawInput)) return deny("policy");
		const safeOptions = req.options.filter(({ optionId }) => !/^allow_(?:always_permanent|permanent|session_)/.test(optionId));
		const allowOnce = safeOptions.find(({ kind }) => kind === "allow_once");
		const autoAllow = allowOnce ?? safeOptions.find(({ kind }) => kind === "allow_always");
		const key = call?.name && rawInput ? exactCallSignature(tool, rawInput, this.task.cwd) : undefined;
		if (key && allowOnce && this.allowOnce.delete(key)) return outcomeForOptionId(req.options, allowOnce.optionId);
		if (this.task.autoApproveMode === "yolo" && key && autoAllow) {
			return outcomeForOptionId(req.options, autoAllow.optionId);
		}
		// A persistent ACP grant would bypass subsequent guidance checks.
		if (this.task.autoApproveMode === "auto" && allowOnce) {
			const ctx = this.sessionCtx;
			// Without a parent context or an identifiable call there is nothing to evaluate;
			// pi-backend always has both here, so this records no stat.
			if (!ctx || !call?.name || !rawInput) return deny("evaluator");
			const signal = ctx.signal ? AbortSignal.any([ctx.signal, conn.lifetime.signal]) : conn.lifetime.signal;
			try {
				const result = signal.aborted ? undefined : await this.deps.onEvaluateCall?.({ ...ctx, cwd: this.task.cwd, signal }, tool, rawInput);
				if (!this.active(conn) || signal.aborted) return { outcome: "cancelled" } as const;
				if (result?.decision === "allow") {
					if (result.source !== "list") {
						this.reportStat("evaluatorAllows");
						if (result.fallbackUsed) this.reportStat("jevChatFallbacks");
					}
					return outcomeForOptionId(req.options, allowOnce.optionId);
				}
				if (!result) {
					// No evaluator verdict available: pi-backend records an evaluator failure.
					this.reportStat("evaluatorFailures");
					this.reportStat("softRejections");
				} else if (result.source !== "list") {
					this.reportStat("softRejections");
					if (result.evaluatorFailure) this.reportStat("evaluatorFailures");
				}
			} catch {
				if (!this.active(conn) || signal.aborted) return { outcome: "cancelled" } as const;
				this.reportStat("evaluatorFailures");
				this.reportStat("softRejections");
			}
			return deny("evaluator");
		}
		const preview = compactPreview(rawInput ? JSON.stringify(rawInput) : call?.locations ? JSON.stringify(call.locations) : undefined);
		const title = `[subagent ${this.displayName}] approval required\n\n${compactPreview(call?.title) ?? tool}${preview ? `\n${preview}` : ""}`;
		const options = req.options.filter(({ kind }) => ["allow_once", "allow_always", "reject_once", "reject_always"].includes(kind));
		this.phase("waiting for user approval");
		const choice = await this.approve(conn, title, [...new Set(options.map(({ name }) => name))]);
		if (!this.active(conn)) return { outcome: "cancelled" } as const;
		this.phase("resuming after approval decision");
		const selected = options.filter((option) => option.name === choice);
		if (selected.length !== 1 || selected[0]!.kind.startsWith("reject")) {
			// A dismissed dialog records nothing, like pi-backend's ask() on cancel.
			if (choice !== undefined) this.reportStat("humanDenials");
			return deny(choice === undefined ? "dismissed" : "user");
		}
		this.reportStat("humanApprovals");
		return outcomeForOptionId(req.options, selected[0]!.optionId);
	}

	private async approve(conn: Connection, title: string, choices: string[], timeout?: AbortSignal): Promise<string | undefined> {
		const ctx = this.sessionCtx;
		if (!ctx || !this.active(conn)) return undefined;
		const signals = [conn.lifetime.signal];
		if (ctx.signal) signals.push(ctx.signal);
		if (timeout) signals.push(timeout);
		const signal = AbortSignal.any(signals);
		if (signal.aborted) return undefined;
		try {
			const choice = await this.deps.onApprovalRequest({ ...ctx, signal }, title, choices);
			return signal.aborted ? undefined : choice;
		} catch { return undefined; }
	}

	private async requestHumanReview(conn: Connection, { justification }: { justification: string }): Promise<string> {
		const entry = this.rejections.at(-1);
		const key = entry?.rawInput && exactCallSignature(entry.tool, entry.rawInput, this.task.cwd);
		if (!this.active(conn) || !entry || !key) {
			throw new Error("No rejected tool call in this run to escalate. Reconsider the action before attempting it again.");
		}
		if (entry.reason === "policy" || isDenied(this.task.cwd, entry.tool, entry.rawInput)) return "Denied by the approval policy. Do not retry this call.";
		// One dialog per exact call: if the agent escalates again after its call timed
		// out, the repeat awaits the first decision instead of stacking dialogs.
		const pending = this.pendingReviews.get(key);
		if (pending) return pending;
		// One stat per review dialog, like the APPROVAL_TOOL handler in pi-backend.
		this.reportStat("escalations");
		const review = this.reviewOnce(conn, entry, key, justification);
		this.pendingReviews.set(key, review);
		void review.then(() => this.pendingReviews.delete(key), () => this.pendingReviews.delete(key));
		return review;
	}

	private async reviewOnce(conn: Connection, entry: RejectedCall, key: string, justification: string): Promise<string> {
		const normalized = normalizeVibeCall(entry.tool, entry.rawInput ?? {});
		const title = `[subagent ${this.displayName}] approve escalated tool call?\n\n`
			+ `${formatToolCallPreview(normalized.tool, buildMatchInput(normalized.tool, normalized.input), this.task.cwd)}\n\n`
			+ `Agent justification:\n${justification}\n\n(${entry.reason})`;
		this.phase("waiting for user approval");
		// Mirror vibe's program budget: when vibe kills the calling program at this age,
		// the escalation can never be answered in time, so dismiss the dialog and record
		// no grant. A retry after continuation asks again via a fresh permission request.
		const budgetMs = this.deps.programBudgetMs ?? VIBE_PROGRAM_BUDGET_MS;
		const timeout = new AbortController();
		const ctx = this.sessionCtx;
		const startPrompt = conn.prompt;
		const timer = setTimeout(() => {
			timeout.abort();
			if (this.active(conn) && (conn.prompt === undefined || conn.prompt === startPrompt)) {
				this.phase("escalation timed out");
			}
		}, budgetMs);
		const choice = await this.approve(conn, title, [...ESCALATION_CHOICES], timeout.signal);
		clearTimeout(timer);
		if (!this.active(conn)) return "Approval was cancelled. Pursue a safer approach or tell the user what is blocked.";
		if (!timeout.signal.aborted) this.phase("resuming after approval decision");
		let decision = choice;
		if (choice !== undefined && choice !== "Approve once" && choice !== "Deny") {
			// The shared dialog's guidance options return a forwarded guidance request;
			// commit it session-wide like the pi-native path, which then approves once.
			const edit = parseGuidanceRequest(choice);
			if (!edit || !ctx || !this.deps.onGuidanceRequest) return "Approval was cancelled. Pursue a safer approach or tell the user what is blocked.";
			const signal = AbortSignal.any([conn.lifetime.signal, timeout.signal, ...(ctx.signal ? [ctx.signal] : [])]);
			try {
				signal.throwIfAborted();
				await this.deps.onGuidanceRequest(edit, { ...ctx, signal });
				signal.throwIfAborted();
			} catch { return "Approval was cancelled. Pursue a safer approach or tell the user what is blocked."; }
			decision = "Approve once";
		}
		if (decision === "Approve once") {
			// The grant survives the end of the turn that triggered the escalation: the
			// calling program may already be dead, and the exact retry happens later.
			this.allowOnce.add(key);
			this.reportStat("humanApprovals");
			return "Approved once. Retry the exact original tool call; changing its arguments requires a new evaluation.";
		}
		if (decision === "Deny") {
			this.reportStat("humanDenials");
			return "Denied by the user. Do not retry this call during this run; pursue a safer approach.";
		}
		return "Approval was cancelled. Pursue a safer approach or tell the user what is blocked.";
	}
}

class VibeFailure extends Error {
	constructor(message: string, readonly kind: FailureKind) { super(message); }
}
