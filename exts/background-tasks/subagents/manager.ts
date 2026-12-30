import { randomUUID } from "node:crypto";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir, SessionManager, type ContextUsage, type ExtensionContext, type RpcExtensionUIRequest } from "@earendil-works/pi-coding-agent";
import {
	type AutoApproveStat,
	parseApprovalTitle,
	parseAutoApproveStat,
	SUBAGENT_TASK_COMMAND, sandboxTitle,
	SUBAGENT_FAST_COMMAND,
	fastModeAck,
	SUBAGENT_HANDSHAKE_COMMAND,
	SUBAGENT_ORIGIN_ENV,
	SUBAGENT_PROTOCOL_ENV,
	SUBAGENT_PROTOCOL_VERSION,
	protocolAck,
	protocolMismatch,
	taskPolicyAck,
	SUBAGENT_RUN_ID_ENV,
	SUBAGENT_TOKEN_ENV,
} from "../../shared/subagent-protocol.ts";
import {
	cancellableEditor, type ApprovalGuidance, type GuidanceRequest, isGuidanceTitle, parseGuidanceRequest, GuidanceError, guidanceFailure,
} from "../../shared/approval-guidance.ts";
import { childTools } from "../../auto-approve/worker.ts";
import { workerId } from "../../backlog/task.ts";
import { writeSession } from "../../worktrees/sessions.ts";
import { type ResolvedSubagentTask, supervisionPrompt } from "./agents.ts";
import { type PiInvocation, resolvePiInvocation, RpcProcess } from "./rpc.ts";
import { needsRecovery } from "./status.ts";
import type { PersistedSubagentRun } from "./state.ts";
import { VibeRun, type EvaluateVibeCall, type VibeInvocation } from "./vibe.ts";
import type { Supervisor } from "../../sandbox/access.ts";
import { resolveVibeAcpCommand } from "./acp.ts";
import type { SubagentModelsConfig } from "./model-config.ts";

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

export function canCancel(snapshot: SubagentSnapshot): boolean {
	return !TERMINAL_STATUSES.has(snapshot.status) || (snapshot.status === "failed" && !!snapshot.recoverable);
}
export const MAX_ACTIVITY_ITEMS = 50;
const MAX_RETAINED_RUNS = 32;
const SESSION_ENV_VARS = new Set([
	"PI_SESSION_ID",
	"PI_SESSION_FILE",
	"PI_PROVIDER",
	"PI_MODEL",
	"PI_REASONING_LEVEL",
]);

// Completed is retained for historical tool results.
export type SubagentStatus = "starting" | "running" | "idle" | "completed" | "failed" | "cancelled";
export type FailureKind = "provider" | "aborted" | "process" | "protocol" | "policy";

class SubagentFailure extends Error {
	constructor(message: string, readonly kind: FailureKind) {
		super(message);
	}
}

export interface SubagentActivity {
	at: number;
	message: string;
}

export type UsageTotals = import("@earendil-works/pi-ai").Usage;
const usageBreakdowns = ["cacheWrite1h", "reasoning", "imageOutput"] as const;

export interface SubagentSnapshot {
	id: string;
	backend?: "pi" | "vibe";
	task: string;
	taskNumber: number;
	cwd: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	status: SubagentStatus;
	phase: string;
	startedAt: number;
	taskEndedAt?: number;
	updatedAt: number;
	output?: string;
	error?: string;
	failureKind?: FailureKind;
	previousFailure?: { kind: FailureKind; message: string };
	sessionFile?: string;
	recoverable?: boolean;
	activity: SubagentActivity[];
	contextUsage?: ContextUsage;
	usage: UsageTotals;
	totalUsage: UsageTotals;
}

export interface OperationHooks {
	ctx: ExtensionContext;
	onUpdate?: () => void;
	onStart?: (snapshot: SubagentSnapshot) => void;
	onEnd?: (snapshot: SubagentSnapshot) => void;
}

export function emptyUsage(): UsageTotals {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function addUsage(target: UsageTotals, source: Partial<UsageTotals> | undefined): void {
	if (!source) return;
	target.input += source.input ?? 0;
	target.output += source.output ?? 0;
	target.cacheRead += source.cacheRead ?? 0;
	target.cacheWrite += source.cacheWrite ?? 0;
	for (const key of usageBreakdowns) {
		if (source[key] !== undefined) target[key] = (target[key] ?? 0) + source[key];
	}
	target.totalTokens += source.totalTokens ?? 0;
	const cost = source.cost;
	if (!cost) return;
	target.cost.input += cost.input ?? 0;
	target.cost.output += cost.output ?? 0;
	target.cost.cacheRead += cost.cacheRead ?? 0;
	target.cost.cacheWrite += cost.cacheWrite ?? 0;
	if (target.cost.totalFromProvider || cost.totalFromProvider) {
		target.cost.totalFromProvider = (!target.cost.total || !!target.cost.totalFromProvider) && (!cost.total || !!cost.totalFromProvider);
	}
	target.cost.total += cost.total ?? 0;
}

export function sumUsage(usages: UsageTotals[]): UsageTotals {
	const total = emptyUsage();
	for (const usage of usages) addUsage(total, usage);
	return total;
}

export function usageDifference(total: UsageTotals, accounted: UsageTotals): UsageTotals {
	const delta: UsageTotals = {
		input: Math.max(0, total.input - accounted.input),
		output: Math.max(0, total.output - accounted.output),
		cacheRead: Math.max(0, total.cacheRead - accounted.cacheRead),
		cacheWrite: Math.max(0, total.cacheWrite - accounted.cacheWrite),
		totalTokens: Math.max(0, total.totalTokens - accounted.totalTokens),
		cost: {
			input: Math.max(0, total.cost.input - accounted.cost.input),
			output: Math.max(0, total.cost.output - accounted.cost.output),
			cacheRead: Math.max(0, total.cost.cacheRead - accounted.cost.cacheRead),
			cacheWrite: Math.max(0, total.cost.cacheWrite - accounted.cost.cacheWrite),
			total: Math.max(0, total.cost.total - accounted.cost.total),
		},
	};
	for (const key of usageBreakdowns) {
		if (total[key] !== undefined) delta[key] = Math.max(0, total[key] - (accounted[key] ?? 0));
	}
	return delta;
}

function assistantText(message: Record<string, any>): string {
	if (message.role !== "assistant" || !Array.isArray(message.content)) return "";
	return message.content
		.filter((part: Record<string, any>) => part?.type === "text" && typeof part.text === "string")
		.map((part: Record<string, any>) => part.text)
		.join("\n");
}

export function createChildEnvironment(runId: string, token: string, cwd: string, origin = ""): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!SESSION_ENV_VARS.has(key) && !key.startsWith("PI_SESSION_") && value !== undefined) env[key] = value;
	}
	env.PWD = cwd;
	env[SUBAGENT_ORIGIN_ENV] = origin;
	env[SUBAGENT_RUN_ID_ENV] = runId;
	env[SUBAGENT_TOKEN_ENV] = token;
	env[SUBAGENT_PROTOCOL_ENV] = String(SUBAGENT_PROTOCOL_VERSION);
	return env;
}

async function canonicalDirectory(path: string, base: string): Promise<string> {
	const expanded = path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
	const candidate = resolve(base, expanded);
	const info = await stat(candidate).catch(() => undefined);
	if (!info?.isDirectory()) throw new Error(`Subagent working directory is not a directory: ${candidate}`);
	return realpath(candidate);
}

function outside(parent: string, cwd: string): boolean {
	const path = relative(parent, cwd);
	return path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
}

// Keep canonical paths for approval, sandboxing and spawn, but never resume a child by slot.
function pooledSessionCwd(parent: string, physical: string, child: string) {
	if (!child.includes("/.worktrees/pool/")) return;
	if (!parent.includes("/.worktrees/backlog/") || outside(physical, child)) {
		throw new Error("Start a pooled subagent from its /wt #ID session");
	}
	return join(parent, relative(physical, child));
}

function workerTaskAllowed(task: ResolvedSubagentTask): boolean {
	return process.env.BAKERY_MODE === "task" && task.backend !== "vibe" && !task.model?.startsWith("vibe/") && !task.model?.startsWith("-");
}

export async function verifyCanonicalDirectories(paths: string[], base: string): Promise<void> {
	await Promise.all([...new Set(paths)].map(async (path) => {
		const verified = await canonicalDirectory(path, base);
		if (verified !== path) {
			throw new Error(
				`Working directory changed while starting: ${JSON.stringify(path)} became ${JSON.stringify(verified)}`,
			);
		}
	}));
}

function isDialogRequest(request: RpcExtensionUIRequest): boolean {
	return request.method === "select" || request.method === "confirm" || request.method === "input" || request.method === "editor";
}

export function compactPreview(value: unknown, maxLength = 120): string | undefined {
	if (typeof value !== "string") return undefined;
	const compact = value.replace(/\s+/g, " ").trim();
	if (!compact) return undefined;
	return compact.length > maxLength ? `${compact.slice(0, maxLength - 1)}…` : compact;
}

function formatTaskForApproval(task: string): string {
	return task.split("\n").map((line) => `    ${line}`).join("\n");
}

function toolPhase(toolName: string, args: Record<string, unknown> | undefined): string {
	const subject =
		compactPreview(args?.command) ??
		compactPreview(args?.path) ??
		compactPreview(args?.query) ??
		compactPreview(args?.pattern);
	return subject ? `running ${toolName}: ${subject}` : `running ${toolName}`;
}

class SubagentRun {
	readonly id: string;
	readonly token = randomUUID();
	private rpc?: RpcProcess;
	private suspending = false;
	private uiLifetime = new AbortController();
	private cleanup = Promise.resolve();
	private launch = Promise.resolve();
	private stopping = false;
	private promptInFlight = false;
	private steering?: { pending: number };
	private readonly sessionId: string = randomUUID();
	private readonly sessionDir = join(getAgentDir(), "subagents", this.sessionId);
	private promptDir?: string;
	private hooks?: OperationHooks;
	private expectedProtocolAck?: string;
	private childProtocolVersion?: string;
	private expectedPolicyAck?: string;
	private policyAcknowledged = false;
	private expectedFastAck?: string;
	private fastAcknowledged = false;
	private preparingTask = false;
	private checkpoint?: { promise: Promise<SubagentSnapshot>; resolve: (snapshot: SubagentSnapshot) => void };
	private status: SubagentStatus = "starting";
	private phase = "launching Pi";
	private startedAt = Date.now();
	private taskNumber = 1;
	private taskEndedAt?: number;
	private currentTask: string;
	private updatedAt = this.startedAt;
	private output?: string;
	private error?: string;
	private failureKind?: FailureKind;
	private previousFailure?: { kind: FailureKind; message: string };
	private lastAssistant?: Record<string, any>;
	private readonly activity: SubagentActivity[] = [];
	private contextUsage?: ContextUsage;
	private usage = emptyUsage();
	private readonly totalUsage = emptyUsage();
	private accountedUsage = emptyUsage();

	constructor(
		id: string,
		private readonly task: ResolvedSubagentTask,
		private readonly parentCwd: string,
		private readonly origin: string | undefined,
		private readonly invocation: PiInvocation,
		private readonly routeUi: (run: SubagentRun, request: RpcExtensionUIRequest) => Promise<void>,
		private readonly onStatusChange: () => void,
		private readonly onStateChange: () => void,
		private readonly getFastMode: () => boolean,
		state?: PersistedSubagentRun,
	) {
		this.id = id;
		this.currentTask = task.task;
		this.pushActivity(this.phase);
		if (state) {
			this.sessionId = state.sessionId;
			this.sessionDir = state.sessionDir;
			this.currentTask = state.snapshot.task;
			this.taskNumber = state.snapshot.taskNumber;
			this.startedAt = state.snapshot.startedAt;
			this.taskEndedAt = state.snapshot.taskEndedAt;
			this.updatedAt = state.snapshot.updatedAt;
			this.output = state.snapshot.output;
			this.error = state.snapshot.error;
			this.failureKind = state.snapshot.failureKind;
			this.previousFailure = state.snapshot.previousFailure;
			this.contextUsage = structuredClone(state.snapshot.contextUsage);
			this.usage = structuredClone(state.snapshot.usage);
			Object.assign(this.totalUsage, structuredClone(state.snapshot.totalUsage));
			this.accountedUsage = structuredClone(state.accountedUsage);
			this.status = state.snapshot.status;
			this.phase = state.snapshot.phase;
			this.activity.splice(0, this.activity.length, ...structuredClone(state.snapshot.activity));
			if (this.status === "starting" || this.status === "running") {
				this.status = "idle";
				this.failureKind = "aborted";
				this.taskEndedAt ??= this.updatedAt;
				this.setPhase("interrupted; continue explicitly to recover");
			}
		}
	}

	persistedState(): PersistedSubagentRun {
		return {
			snapshot: this.snapshot(), task: structuredClone(this.task), parentCwd: this.parentCwd,
			sessionId: this.sessionId, sessionDir: this.sessionDir,
			accountedUsage: structuredClone(this.accountedUsage),
		};
	}

	isLive(): boolean {
		return !TERMINAL_STATUSES.has(this.status);
	}

	get displayName(): string {
		return `Subagent ${this.id} in ${this.task.cwd}`;
	}

	setHooks(hooks: OperationHooks | undefined): void {
		this.hooks = hooks;
	}

	private savedSession(): string | undefined {
		return SessionManager.findById(this.task.sessionCwd ?? this.task.cwd, this.sessionId, this.sessionDir);
	}

	private recoveryBlockedReason(): string | undefined {
		if (this.failureKind === "protocol" || this.failureKind === "policy") {
			return `Subagent ${this.id} failed with ${this.failureKind} and cannot be recovered`;
		}
		const file = this.savedSession();
		if (!file) {
			return `Saved session for subagent ${this.id} is missing: ${this.sessionId}`;
		}
		try {
			accessSync(file, constants.R_OK);
		} catch (e: any) {
			if (e?.code === "ENOENT") return `Saved session for subagent ${this.id} is missing: ${this.sessionId}`;
			return `Saved session for subagent ${this.id} is unreadable: ${file}`;
		}
		return undefined;
	}

	private sanitizeErrorForPrompt(message: string, max = 500): string {
		const singleLine = message.replace(/\s+/g, " ").trim();
		return singleLine.length > max ? `${singleLine.slice(0, max - 1)}…` : singleLine;
	}

	isRecoverable(): boolean {
		return needsRecovery(this.status, this.failureKind) && !this.recoveryBlockedReason();
	}

	async steer(text: string): Promise<number> {
		const rpc = this.rpc;
		const checkpoint = this.checkpoint;
		if (!this.isRunning() || !this.promptInFlight || !rpc?.isAgentActive || !checkpoint) {
			throw new Error(`Subagent ${this.id} is ${this.status} and cannot be steered. Wait for active work or use subagent_continue when idle or recoverable.`);
		}
		if (!text.trim()) throw new Error("Steering must not be blank");
		const steering = this.steering ??= { pending: 0 };
		steering.pending++;
		const ended = () => this.checkpoint !== checkpoint || !this.isRunning() || !rpc.isAgentActive;
		try {
			const response = await rpc.send({ type: "steer", message: `Supervisor clarification (not permission): ${text}` });
			steering.pending--;
			if (response.data?.disposition !== "queued") throw new Error("Pi did not queue the steering message");
		} catch (error) {
			if (!ended()) throw error;
		}
		if (ended()) throw new Error(`Subagent ${this.id} task ended during steering; delivery uncertain. Check the result before using subagent_continue.`);
		return this.taskNumber;
	}

	assertCanContinue(): void {
		if (this.suspending || this.checkpoint || this.stopping) {
			throw new Error(`Subagent ${this.id} cannot accept a task while ${this.status}${this.failureKind ? ` (${this.failureKind})` : ""}`);
		}
		if (needsRecovery(this.status, this.failureKind)) {
			const blocked = this.recoveryBlockedReason();
			if (blocked) throw new Error(`Subagent ${this.id} cannot accept a task while ${this.status}${this.failureKind ? ` (${this.failureKind})` : ""}: ${blocked}`);
			return;
		}
		if (this.status === "idle") return;
		throw new Error(`Subagent ${this.id} cannot accept a task while ${this.status}${this.failureKind ? ` (${this.failureKind})` : ""}`);
	}

	snapshot(includeOutput = true): SubagentSnapshot {
		const sessionFile = this.status === "starting" || this.status === "running" ? undefined : this.savedSession();
		return {
			id: this.id,
			task: this.currentTask,
			taskNumber: this.taskNumber,
			cwd: this.task.cwd,
			model: this.task.model,
			thinkingLevel: this.task.thinkingLevel,
			status: this.status,
			phase: this.phase,
			startedAt: this.startedAt,
			taskEndedAt: this.taskEndedAt,
			updatedAt: this.updatedAt,
			output: includeOutput ? this.output : undefined,
			error: this.error,
			failureKind: this.failureKind,
			previousFailure: this.previousFailure ? { ...this.previousFailure } : undefined,
			sessionFile,
			recoverable: this.isRecoverable(),
			activity: this.activity.map((entry) => ({ ...entry })),
			contextUsage: structuredClone(this.contextUsage),
			usage: structuredClone(this.usage),
			totalUsage: structuredClone(this.totalUsage),
		};
	}

	isActive(): boolean { return this.checkpoint !== undefined; }

	transferUsage(transfer: (delta: UsageTotals) => boolean | void): void {
		const previous = this.accountedUsage;
		this.accountedUsage = structuredClone(this.totalUsage);
		let accepted = false;
		const delta = usageDifference(this.totalUsage, previous);
		if (this.usage.cost.totalFromProvider) delta.cost.totalFromProvider = true;
		try { accepted = transfer(delta) !== false; }
		finally { if (!accepted) this.accountedUsage = previous; }
	}

	consumeUsage(): UsageTotals {
		let delta = emptyUsage();
		this.transferUsage((usage) => { delta = usage; });
		this.onStateChange();
		return delta;
	}

	start(): Promise<SubagentSnapshot> {
		return this.begin(() => this.launchInitial());
	}

	private async launchInitial(): Promise<void> {
		if (this.isStopped()) return;
		try {
			await mkdir(this.sessionDir, { recursive: true, mode: 0o700 });
			await this.preparePrompt();
			if (this.isStopped()) return;
			await verifyCanonicalDirectories([this.parentCwd, this.task.cwd], this.parentCwd);
			if (this.isStopped()) return;
			const file = this.task.sessionCwd && writeSession(SessionManager.create(this.task.sessionCwd, this.sessionDir, { id: this.sessionId }));
			const rpc = await this.startRpc(file);
			if (!this.isStopped()) await this.handshake();
			this.preparingTask = true;
			if (!this.isStopped()) await this.syncFastPreference();
			if (this.isStopped()) return;
			this.preparingTask = false;
			this.setStatus("running");
			this.setPhase("starting model");
			this.emitUpdate();
			await this.prompt(rpc, `Task: ${this.task.task}`);
		} catch (error) {
			this.fail(error instanceof Error ? error.message : String(error), error instanceof SubagentFailure ? error.kind : "process");
		}
	}

	continue(task: string, getAutoApproveMode: () => string, hooks: OperationHooks): Promise<SubagentSnapshot> {
		this.assertCanContinue();
		if (workerId() && outside(realpathSync(hooks.ctx.cwd), this.task.cwd)) throw new Error("Bakery subagent outside worker workspace");
		if (!task.trim()) throw new Error("Subagent task must not be blank");
		const recovering = needsRecovery(this.status, this.failureKind);
		if (recovering) this.previousFailure = { kind: this.failureKind ?? (this.status === "cancelled" ? "aborted" : "process"), message: this.error ?? "Previous attempt interrupted" };
		this.setStatus("running");
		this.preparingTask = true;
		this.hooks = hooks;
		this.currentTask = task;
		this.taskNumber++;
		this.startedAt = Date.now();
		this.taskEndedAt = undefined;
		this.output = undefined;
		this.error = undefined;
		this.failureKind = undefined;
		this.lastAssistant = undefined;
		this.activity.length = 0;
		this.usage = emptyUsage();
		this.setPhase("preparing follow-up task");
		return this.begin(() => this.launchFollowup(task, getAutoApproveMode, recovering));
	}

	private async launchFollowup(task: string, getAutoApproveMode: () => string, recovering: boolean): Promise<void> {
		if (!this.isRunning()) return;
		try {
			if (recovering) {
				this.expectedProtocolAck = undefined;
				this.childProtocolVersion = undefined;
				this.expectedPolicyAck = undefined;
				this.policyAcknowledged = false;
			}
			await verifyCanonicalDirectories([this.task.cwd], this.parentCwd);
			if (!this.isRunning()) return;
			// Pi can queue steering even after settlement. An unacknowledged RPC may
			// still enqueue after clear_queue, so never reuse that process.
			if (this.steering && this.rpc) {
				if (this.steering.pending) {
					const stale = this.rpc;
					this.rpc = undefined;
					await stale.stop();
					await this.cleanupPrompt();
				} else {
					await this.rpc.send({ type: "clear_queue" });
				}
			}
			this.steering = undefined;
			if (!this.isRunning()) return;
			if (!this.rpc) await this.reopen();
			if (!this.isRunning()) return;
			const rpc = this.rpc;
			if (!rpc) throw new Error("Subagent process is not running");
			const commands = await rpc.send({ type: "get_commands" });
			if (!this.isRunning()) return;
			if (!commands.data?.commands?.some((command: { name: string }) => command.name === SUBAGENT_TASK_COMMAND)) {
				throw new SubagentFailure("Subagent task policy command is unavailable", "policy");
			}
			const autoApproveMode = getAutoApproveMode();
			this.expectedPolicyAck = taskPolicyAck(this.token, autoApproveMode);
			this.policyAcknowledged = false;
			const response = await rpc.send({
				type: "prompt",
				message: `/${SUBAGENT_TASK_COMMAND} ${this.token} ${autoApproveMode}`,
			});
			await rpc.flushEvents();
			if (!this.isRunning()) return;
			this.expectedPolicyAck = undefined;
			if (response.data?.disposition !== "handled" || !this.policyAcknowledged) {
				throw new SubagentFailure("Subagent approval policy update was not acknowledged", "policy");
			}
			await this.syncFastPreference();
			if (!this.isRunning()) return;
			this.setPhase("starting model");
			this.emitUpdate();
			this.preparingTask = false;
			const taskMessage = recovering
				? `Task: ${task}\n\n[Previous attempt was interrupted (error: ${this.sanitizeErrorForPrompt(this.previousFailure?.message ?? this.error ?? "unknown")}). Inspect existing state before repeating consequential actions that may have side effects.]`
				: `Task: ${task}`;
			await this.prompt(rpc, taskMessage);
		} catch (error) {
			this.fail(error instanceof Error ? error.message : String(error), error instanceof SubagentFailure ? error.kind : "process");
		}
	}

	private async prompt(rpc: RpcProcess, message: string): Promise<void> {
		this.promptInFlight = true;
		const response = await rpc.send({ type: "prompt", message });
		if (response.data?.disposition !== "started") {
			throw new SubagentFailure("Pi did not start the assigned task", "protocol");
		}
	}

	private createRpc(): RpcProcess {
		const rpc: RpcProcess = new RpcProcess(
			this.invocation, this.task.cwd, createChildEnvironment(this.id, this.token, this.task.cwd, this.origin),
			(event) => this.rpc === rpc ? this.handleEvent(event) : Promise.resolve(),
			(error) => { if (this.rpc === rpc) this.handleExit(rpc, error); },
			(event) => this.isGuidanceEvent(event),
		);
		return rpc;
	}

	private async startRpc(file?: string) {
		const rpc = this.rpc = this.createRpc();
		const state = await rpc.connect(this.buildArguments(file));
		if (this.task.sessionCwd && (state?.sessionFile !== file || state?.sessionId !== this.sessionId || this.savedSession() !== file)) {
			throw new SubagentFailure("Unexpected subagent worktree session", "protocol");
		}
		return rpc;
	}

	private async reopen(): Promise<void> {
		const sessionFile = this.savedSession();
		if (!sessionFile) {
			throw new Error(`Saved session for subagent ${this.id} is missing: ${this.sessionId}`);
		}
		await this.preparePrompt();
		if (!this.isRunning()) {
			await this.cleanupPrompt();
			return;
		}
		const rpc = await this.startRpc(sessionFile);
		if (!this.isStopped()) await this.handshake();
		if (this.isStopped()) await rpc.stop();
	}

	private async handshake(): Promise<void> {
		const rpc = this.rpc!;
		const version = String(SUBAGENT_PROTOCOL_VERSION);
		try {
			const commands = await rpc.send({ type: "get_commands" });
			if (!commands.data?.commands?.some((command: { name: string }) => command.name === SUBAGENT_HANDSHAKE_COMMAND)) {
				throw new Error(protocolMismatch(version, undefined));
			}
			this.expectedProtocolAck = protocolAck(this.token, version);
			this.childProtocolVersion = undefined;
			const response = await rpc.send({ type: "prompt", message: `/${SUBAGENT_HANDSHAKE_COMMAND} ${this.token} ${version}` });
			await rpc.flushEvents();
			if (this.childProtocolVersion !== undefined && this.childProtocolVersion !== version) {
				throw new Error(protocolMismatch(version, this.childProtocolVersion));
			}
			if (response.data?.disposition !== "handled" || this.childProtocolVersion === undefined) {
				throw new Error("Subagent protocol handshake was not acknowledged. Run /reload in the parent session, then restart the subagent.");
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new SubagentFailure(message.startsWith("Timed out") ? "Subagent protocol handshake timed out. Restart the subagent; if it persists, reload the parent session." : message, "protocol");
		} finally {
			this.expectedProtocolAck = undefined;
		}
	}

	private async syncFastPreference(): Promise<void> {
		const rpc = this.rpc;
		if (!rpc || this.isStopped()) return;
		try {
			const commands = await rpc.send({ type: "get_commands" });
			if (this.isStopped() || this.rpc !== rpc) return;
			const enabled = this.getFastMode();
			const available = commands.data?.commands?.some((command: { name: string; source?: string }) =>
				command.name === SUBAGENT_FAST_COMMAND && command.source === "extension");
			if (!available) {
				if (enabled) throw new SubagentFailure("Subagent Fast mode command is unavailable. Load fast-mode in the child, then restart the subagent.", "protocol");
				return;
			}
			this.expectedFastAck = fastModeAck(this.token, enabled);
			this.fastAcknowledged = false;
			const response = await rpc.send({
				type: "prompt",
				message: `/${SUBAGENT_FAST_COMMAND} ${this.token} ${enabled ? "on" : "off"}`,
			});
			await rpc.flushEvents();
			if (this.isStopped() || this.rpc !== rpc) return;
			if (response.data?.disposition !== "handled" || !this.fastAcknowledged) {
				throw new SubagentFailure("Subagent Fast mode update was not acknowledged. Run /reload in the parent, then restart the subagent.", "protocol");
			}
		} catch (error) {
			if (error instanceof SubagentFailure) throw error;
			throw new SubagentFailure(`Subagent Fast mode update failed: ${error instanceof Error ? error.message : String(error)}`, "protocol");
		} finally {
			this.expectedFastAck = undefined;
		}
	}

	async suspend(): Promise<void> {
		this.suspending = true;
		if (this.checkpoint && !this.stopping) {
			this.taskEndedAt = Date.now();
			this.failureKind = "aborted";
			this.setStatus("idle");
			this.setPhase("interrupted; continue explicitly to recover");
		}
		await this.stop();
	}

	async cancel(): Promise<SubagentSnapshot> {
		if (this.status !== "completed" && this.status !== "cancelled") {
			this.taskEndedAt ??= Date.now();
			this.setStatus("cancelled");
			this.error = "Cancelled by supervisor";
			this.failureKind ??= "aborted";
			this.setPhase("cancelled");
		}
		await this.stop();
		return this.snapshot();
	}

	private stop(): Promise<void> {
		if (this.stopping) return this.cleanup;
		this.stopping = true;
		this.uiLifetime.abort();
		const rpc = this.rpc;
		this.cleanup = (async () => {
			try {
				// Pi unsubscribes from RPC events before SIGTERM cleanup. Abort while usage is still observable.
				if (rpc && this.promptInFlight && (this.suspending || this.status === "cancelled")) {
					await rpc.send({ type: "abort" }, 1_000).catch(() => {});
				}
				await rpc?.stop();
				await this.launch;
				await rpc?.flushEvents();
			} finally {
				this.rpc = undefined;
				await this.cleanupPrompt();
				this.stopping = false;
				this.settleCheckpoint();
			}
		})();
		return this.cleanup;
	}

	uiResponder(): (response: Record<string, unknown>) => void {
		const rpc = this.rpc;
		const signal = this.uiLifetime.signal;
		return (response) => {
			if (this.rpc !== rpc || this.isStopped() || signal.aborted) return;
			if (!rpc) throw new Error("Subagent process is not running");
			rpc.sendUiResponse(response);
		};
	}

	currentContext(): ExtensionContext | undefined {
		const ctx = this.hooks?.ctx;
		return ctx ? { ...ctx, signal: AbortSignal.any([
			this.uiLifetime.signal, ...(ctx.signal ? [ctx.signal] : []),
		]) } : undefined;
	}

	private setStatus(status: SubagentStatus): void {
		if (this.status === status) return;
		this.status = status;
		if (TERMINAL_STATUSES.has(status)) this.uiLifetime.abort();
		this.onStatusChange();
	}

	private isRunning(): boolean {
		return this.status === "running" && !this.suspending;
	}

	private isStopped(): boolean {
		return TERMINAL_STATUSES.has(this.status) || this.suspending || this.stopping;
	}

	private buildArguments(sessionFile?: string): string[] {
		if (this.task.sessionCwd && (realpathSync(this.task.sessionCwd) !== this.task.cwd || !sessionFile || this.savedSession() !== sessionFile)) {
			throw new Error("Subagent worktree session changed");
		}
		const args = ["--mode", "rpc", "--session-dir", this.sessionDir];
		if (sessionFile) args.push("--session", sessionFile);
		else args.push("--session-id", this.sessionId);
		if (this.task.model) args.push("--model", this.task.model);
		if (this.task.thinkingLevel) args.push("--thinking", this.task.thinkingLevel);
		if (workerId()) {
			const paths: unknown = JSON.parse(process.env.BAKERY_EXTENSIONS ?? "null");
			if (!Array.isArray(paths) || !paths.length || !paths.every(path => typeof path === "string" && isAbsolute(path))) {
				throw new Error("Missing trusted Bakery extensions");
			}
			// Bakery can run directly from a checkout without Pi package registration.
			args.push("--skill", fileURLToPath(new URL("../../../skills/implementation-reviewer", import.meta.url)));
			args.push("--no-approve", "--no-mcp", "-ne", ...paths.flatMap(path => ["-e", path]), "--tools", childTools.join(","));
		} else {
			if (this.task.tools?.length) args.push("--tools", this.task.tools.join(","));
			else if (this.task.tools) args.push("--no-tools");
			if (!this.task.tools?.includes("tool_search")) args.push("--no-mcp");
			if (this.task.autoApproveMode) args.push("--auto", this.task.autoApproveMode);
		}
		if (this.promptDir) args.push("--append-system-prompt", join(this.promptDir, "prompt.md"));
		return args;
	}

	private async preparePrompt(): Promise<void> {
		this.promptDir = await mkdtemp(join(tmpdir(), "pi-subagent-"));
		const promptPath = join(this.promptDir, "prompt.md");
		await writeFile(promptPath, workerId() ? supervisionPrompt("pi") : this.task.systemPrompt, { mode: 0o600 });
	}

	private async cleanupPrompt(): Promise<void> {
		if (!this.promptDir) return;
		const directory = this.promptDir;
		this.promptDir = undefined;
		await rm(directory, { recursive: true, force: true }).catch(() => {});
	}

	private begin(launch: () => Promise<void>): Promise<SubagentSnapshot> {
		if (this.checkpoint) throw new Error(`Subagent ${this.id} already has a pending checkpoint`);
		let resolveCheckpoint!: (snapshot: SubagentSnapshot) => void;
		const promise = new Promise<SubagentSnapshot>((resolve) => {
			resolveCheckpoint = resolve;
		});
		this.checkpoint = { promise, resolve: resolveCheckpoint };
		this.uiLifetime = new AbortController();
		this.launch = Promise.resolve().then(launch);
		try {
			this.hooks?.onStart?.(this.snapshot());
			this.emitUpdate();
		} catch (error) { this.fail(String(error)); }
		return promise;
	}

	private settleCheckpoint(): void {
		const checkpoint = this.checkpoint;
		const hooks = this.hooks;
		this.checkpoint = undefined;
		this.hooks = undefined;
		this.promptInFlight = false;
		this.uiLifetime.abort();
		const snapshot = this.snapshot();
		try {
			if (checkpoint) hooks?.onEnd?.(snapshot);
			this.onStateChange();
		} finally { checkpoint?.resolve(snapshot); }
	}

	private touch(): void {
		this.updatedAt = Date.now();
	}

	private setPhase(phase: string): void {
		this.touch();
		if (this.phase === phase) return;
		this.phase = phase;
		this.pushActivity(phase);
	}

	private pushActivity(message: string): void {
		this.touch();
		this.activity.push({ at: this.updatedAt, message });
		if (this.activity.length > MAX_ACTIVITY_ITEMS) this.activity.shift();
	}

	private emitUpdate(): void {
		this.hooks?.onUpdate?.();
	}

	private async refreshContextUsage(): Promise<void> {
		const rpc = this.rpc;
		if (!rpc) return;
		try {
			const response = await rpc.send({ type: "get_session_stats" });
			if (this.rpc === rpc && !this.isStopped()) this.contextUsage = response.data?.contextUsage;
		} catch {
			if (this.rpc === rpc) this.contextUsage = undefined;
		}
	}

	private isGuidanceEvent(event: Record<string, any>): boolean {
		return event.type === "extension_ui_request" && event.method === "input" &&
			(isGuidanceTitle(event.title, this.token) || event.title === sandboxTitle(this.token));
	}

	private async handleEvent(event: Record<string, any>): Promise<void> {
		if (this.promptInFlight) {
			const usage = event.type === "compaction_end" ? event.result?.usage
				: event.type === "entry_appended" && event.entry?.type === "usage" ? event.entry.usage
				: event.type === "message_end" && ["assistant", "toolResult"].includes(event.message?.role)
					? event.message.usage : undefined;
			addUsage(this.usage, usage);
			addUsage(this.totalUsage, usage);
		}
		if (this.isStopped()) return;
		const source = this.rpc;
		if (this.status === "idle" || this.preparingTask) {
			const dialog = event.type === "extension_ui_request" && isDialogRequest(event as RpcExtensionUIRequest);
			if (dialog || ["agent_start", "agent_settled", "turn_start", "message_start", "message_end", "tool_execution_start"].includes(event.type)) {
				this.fail("Unexpected subagent activity outside an assigned task", "protocol");
				return;
			}
			if (this.status === "idle") return;
		}
		if (event.type === "extension_ui_request") {
			const request = event as RpcExtensionUIRequest;
			if (request.method === "notify" && typeof request.message === "string" && (request.message.startsWith("Subagent protocol mismatch:") || request.message.startsWith("Subagent protocol failure:"))) {
				this.fail(request.message, "protocol");
				return;
			}
			if (request.method === "notify" && typeof request.message === "string" && this.expectedProtocolAck && request.message.startsWith(protocolAck(this.token, ""))) {
				this.childProtocolVersion = request.message.slice(protocolAck(this.token, "").length);
				return;
			}
			if (request.method === "notify" && this.expectedPolicyAck && request.message === this.expectedPolicyAck) {
				this.policyAcknowledged = true;
				return;
			}
			if (request.method === "notify" && (request.message === fastModeAck(this.token, true) || request.message === fastModeAck(this.token, false))) {
				if (request.message === this.expectedFastAck) this.fastAcknowledged = true;
				return;
			}

			if (this.isGuidanceEvent(event)) {
				await this.routeUi(this, request);
				return;
			}

			if (isDialogRequest(request)) {
				const approval = "title" in request && parseApprovalTitle(request.title, this.token) !== undefined;
				this.setPhase(approval ? "waiting for user approval" : "waiting for user input");
				this.emitUpdate();
			}
			try {
				await this.routeUi(this, request);
			} finally {
				if (this.rpc === source && isDialogRequest(request) && this.status === "running") {
					this.setPhase("resuming after user input");
					this.emitUpdate();
				}
			}
			return;
		}

		if (["agent_start", "message_end", "compaction_end"].includes(event.type)) {
			await this.refreshContextUsage();
			if (this.isStopped() || this.rpc !== source) return;
		}

		switch (event.type) {
			case "agent_start":
				this.setPhase("model working");
				break;
			case "turn_start":
				this.setPhase("model thinking");
				break;
			case "message_start":
				if (event.message?.role === "assistant") this.setPhase("model responding");
				else this.touch();
				break;
			case "message_update": {
				const previousPhase = this.phase;
				const streamType = String(event.assistantMessageEvent?.type ?? "");
				if (streamType.startsWith("thinking")) this.setPhase("model thinking");
				else if (streamType.startsWith("toolcall")) this.setPhase("preparing tool call");
				else if (streamType.startsWith("text")) this.setPhase("drafting response");
				else this.touch();
				if (this.phase === previousPhase) return;
				break;
			}
			case "message_end":
				if (event.message) {
					if (event.message.role === "assistant") {
						this.lastAssistant = event.message;
						const text = assistantText(event.message);
						if (text) this.output = text;
					}
				}
				this.touch();
				break;
			case "tool_execution_start":
				this.setPhase(toolPhase(String(event.toolName), event.args));
				break;
			case "tool_execution_update":
				this.touch();
				return;
			case "tool_execution_end":
				this.setPhase(`${event.isError ? "failed" : "finished"} ${String(event.toolName)}`);
				break;
			case "turn_end":
				this.setPhase(Array.isArray(event.toolResults) && event.toolResults.length ? "processing tool results" : "finishing");
				break;
			case "agent_end":
				this.setPhase("finalizing");
				break;
			case "compaction_start":
				this.setPhase("compacting context");
				break;
			case "compaction_end":
				this.setPhase("finishing compaction");
				break;
			case "extension_error":
				this.pushActivity(`extension error: ${String(event.error ?? "unknown")}`);
				break;
			case "agent_settled": {
				await this.launch;
				if (this.isStopped() || !this.checkpoint) return;
				if (event.aborted === true) {
					this.fail("Subagent stopped: aborted", "aborted");
					return;
				}
				const lastAssistant = this.lastAssistant;
				if (lastAssistant?.stopReason === "error" || lastAssistant?.stopReason === "aborted") {
					this.fail(lastAssistant.errorMessage || `Subagent stopped: ${lastAssistant.stopReason}`, lastAssistant.stopReason === "error" ? "provider" : "aborted");
				} else {
					this.setStatus("idle");
					this.setPhase("task complete; idle");
					this.taskEndedAt = this.updatedAt;
					this.settleCheckpoint();
				}
				return;
			}
			default:
				this.touch();
		}
		this.emitUpdate();
	}

	private handleExit(rpc: RpcProcess, error: Error | undefined): void {
		if (this.isStopped()) return;
		this.uiLifetime.abort();
		void rpc.flushEvents().then(() => {
			if (this.rpc === rpc) this.fail(error?.message ?? "Subagent process exited unexpectedly");
		});
	}

	private fail(message: string, kind: FailureKind = "process"): void {
		if (this.isStopped()) return;
		this.taskEndedAt ??= Date.now();
		this.setStatus("failed");
		this.error = message;
		this.failureKind = kind;
		// Determine recoverability after setting error/kind (saved session already exists for most failures)
		const blocked = this.recoveryBlockedReason();
		this.setPhase(blocked ? "failed" : "failed; continue explicitly after considering the error");
		this.pushActivity(message);
		void this.stop();
	}
}

type ManagedRun = SubagentRun | VibeRun;

export interface SubagentManagerOptions {
	origin?: string;
	sandbox?: Supervisor;
	invocation?: PiInvocation;
	resolveVibeCommand?: () => VibeInvocation;
	loadVibePreferences?: () => SubagentModelsConfig;
	onEvaluateCall?: EvaluateVibeCall;
	getFastMode?: () => boolean;
	onLiveCountChange?: (count: number) => void;
	onAutoApproveStat?: (stat: AutoApproveStat, runId: string) => void;
	/** Vibe-backend approval stats, forwarded to the parent's auto-approve counter. */
	onStat?: (stat: AutoApproveStat, runId: string) => void;
	onGuidanceRequest?: (request: GuidanceRequest, ctx: ExtensionContext) => Promise<ApprovalGuidance>;
	/** Overrides the mirrored vibe run_typescript program budget (tests). */
	programBudgetMs?: number;
	onApprovalRequest?: (ctx: ExtensionContext, title: string, choices: string[]) => Promise<string | undefined>;
	onStateChange?: (runs: PersistedSubagentRun[]) => void;
	onActivity?: () => void;
	onTaskStart?: (snapshot: SubagentSnapshot, toolCallId: string) => void;
	/** Accepts ownership of the delta. Persist it with persistedState() in the same write. */
	onTaskEnd?: (snapshot: SubagentSnapshot, delta: UsageTotals) => boolean | void;
}

export class SubagentManager {
	private readonly runs = new Map<string, ManagedRun>();
	private readonly invocation: PiInvocation;
	private readonly getFastMode: () => boolean;
	private readonly onLiveCountChange?: (count: number) => void;
	private lastLiveCount = 0;
	private readonly onAutoApproveStat?: (stat: AutoApproveStat, runId: string) => void;
	private readonly onStat?: (stat: AutoApproveStat, runId: string) => void;
	private readonly onGuidanceRequest?: SubagentManagerOptions["onGuidanceRequest"];
	private readonly onApprovalRequest?: SubagentManagerOptions["onApprovalRequest"];
	private readonly shutdownController = new AbortController();
	private dialogQueue = Promise.resolve();
	private readonly onStateChange?: (runs: PersistedSubagentRun[]) => void;

	constructor(private readonly options: SubagentManagerOptions = {}) {
		this.invocation = options.invocation ?? resolvePiInvocation();
		this.getFastMode = options.getFastMode ?? (() => false);
		this.onLiveCountChange = options.onLiveCountChange;
		this.onAutoApproveStat = options.onAutoApproveStat;
		this.onStat = options.onStat;
		this.onGuidanceRequest = options.onGuidanceRequest;
		this.onApprovalRequest = options.onApprovalRequest;
		this.onStateChange = options.onStateChange;
	}

	restore(states: PersistedSubagentRun[], cwd?: string): void {
		for (let state of states) {
			if (state.task.sessionCwd || state.task.cwd.includes("/.worktrees/pool/")) {
				if (!cwd || !state.task.sessionCwd || !cwd.includes("/.worktrees/backlog/") || outside(cwd, state.task.sessionCwd)) continue;
				try {
					const parent = realpathSync(cwd);
					const child = realpathSync(state.task.sessionCwd);
					if (pooledSessionCwd(cwd, parent, child) !== state.task.sessionCwd) continue;
					state = { ...state, parentCwd: parent, task: { ...state.task, cwd: child }, snapshot: { ...state.snapshot, cwd: child } };
				} catch { continue; }
			}
			if (workerId() && (!workerTaskAllowed(state.task) || state.snapshot.backend === "vibe" ||
				state.sessionDir !== join(getAgentDir(), "subagents", state.sessionId))) continue;
			const run = this.createRun(state.snapshot.id, state.task, state.parentCwd, state);
			this.runs.set(run.id, run);
		}
		this.publishLiveCount();
	}

	private createRun(id: string, task: ResolvedSubagentTask, parentCwd: string, state?: PersistedSubagentRun): ManagedRun {
		if (task.backend === "vibe") return new VibeRun(id, task, parentCwd, {
			resolveInvocation: this.options.resolveVibeCommand ?? (() => ({ command: resolveVibeAcpCommand() })),
			loadPreferences: this.options.loadVibePreferences,
			access: this.options.sandbox,
			onEvaluateCall: this.options.onEvaluateCall,
			onStat: this.onStat ? (stat) => this.onStat!(stat, id) : undefined,
			onGuidanceRequest: this.options.onGuidanceRequest,
			programBudgetMs: this.options.programBudgetMs,
			onApprovalRequest: (ctx, title, choices) => this.enqueueDialog(() =>
				this.onApprovalRequest ? this.onApprovalRequest(ctx, title, choices) :
					ctx.hasUI ? ctx.ui.select(title, choices, { signal: ctx.signal }) : Promise.resolve(undefined), ctx.signal),
			onLiveCountChange: () => this.publishLiveCount(),
			onStateChange: () => this.publishState(),
		}, state);
		return new SubagentRun(id, task, parentCwd, this.options.origin, this.invocation,
			(current, request) => this.enqueueUserUi(current, request),
			() => this.publishLiveCount(), () => this.publishState(), this.getFastMode, state);
	}

	persistedState(): PersistedSubagentRun[] {
		return [...this.runs.values()].map((run) => run.persistedState());
	}

	private publishState(): void {
		this.onStateChange?.(this.persistedState());
	}

	async dispatch(
		tasks: ResolvedSubagentTask[], parentCwd: string, ctx: ExtensionContext, signal?: AbortSignal, toolCallId: string = randomUUID(),
	): Promise<SubagentSnapshot[]> {
		const startSignal = signal ?? ctx.signal;
		const runs = this.retain(await this.validateTasks(tasks, parentCwd, ctx, startSignal, true), startSignal);
		const accepted: SubagentSnapshot[] = [];
		for (const run of runs) {
			run.setHooks(this.taskHooks(run, ctx, toolCallId, (snapshot) => accepted.push(snapshot)));
			this.observe(run.start(), ctx);
		}
		this.publishLiveCount();
		this.publishState();
		return accepted;
	}

	async steer(id: string, text: string): Promise<number> {
		const run = this.requireRun(id);
		if (run instanceof VibeRun) throw new Error("Vibe messaging is unsupported. Wait for completion and use subagent_continue if needed.");
		return run.steer(text);
	}

	private continuableRun(id: string): ManagedRun {
		const run = this.requireRun(id);
		if (run.isActive()) {
			const hint = run instanceof VibeRun ? "Wait for completion." : "Use message while running or wait for completion.";
			throw new Error(`Subagent ${id} cannot accept a task while ${run.snapshot(false).status}. ${hint}`);
		}
		run.assertCanContinue();
		return run;
	}

	async dispatchContinue(
		id: string, task: string, getAutoApproveMode: () => string, ctx: ExtensionContext, signal?: AbortSignal, toolCallId: string = randomUUID(),
	): Promise<SubagentSnapshot> {
		this.ensureCanStart(this.dispatchSignal(signal ?? ctx.signal));
		const run = this.continuableRun(id);
		if (!task.trim()) throw new Error("Subagent task must not be blank");
		const { cwd } = run.snapshot();
		if (!statSync(cwd).isDirectory() || realpathSync(cwd) !== cwd) {
			throw new Error(`Subagent working directory changed: ${cwd}`);
		}
		let accepted!: SubagentSnapshot;
		this.observe(run.continue(task, getAutoApproveMode, this.taskHooks(run, ctx, toolCallId, (snapshot) => { accepted = snapshot; })), ctx);
		this.publishState();
		return accepted;
	}

	private observe(checkpoint: Promise<SubagentSnapshot>, ctx: ExtensionContext): void {
		void checkpoint.catch((error) => ctx.ui.notify(`Subagent task lifecycle failed: ${String(error)}`, "error"));
	}

	private taskHooks(run: ManagedRun, ctx: ExtensionContext, toolCallId: string, accept: (snapshot: SubagentSnapshot) => void): OperationHooks {
		return {
			ctx: { ...ctx, signal: undefined },
			onUpdate: this.options.onActivity,
			onStart: (snapshot) => {
				accept(snapshot);
				this.options.onTaskStart?.(snapshot, toolCallId);
			},
			onEnd: this.options.onTaskEnd && ((snapshot) => {
				try {
					run.transferUsage((delta) => this.options.onTaskEnd!(snapshot, delta));
				} catch (error) {
					ctx.ui.notify(`Could not transfer subagent ${run.id} usage: ${String(error)}`, "error");
				}
			}),
		};
	}

	private dispatchSignal(signal?: AbortSignal): AbortSignal {
		return signal ? AbortSignal.any([signal, this.shutdownController.signal]) : this.shutdownController.signal;
	}

	private async validateTasks(
		tasks: ResolvedSubagentTask[], parentCwd: string, ctx: ExtensionContext, signal?: AbortSignal, verify = false,
	): Promise<{ cwd: string; tasks: ResolvedSubagentTask[] }> {
		const startSignal = this.dispatchSignal(signal);
		this.ensureCanStart(startSignal);
		if (!tasks.length) throw new Error("At least one subagent task is required");
		if (workerId() && !tasks.every(workerTaskAllowed)) throw new Error("Bakery accepts Pi subagent models only");
		if (tasks.some((task) => !task.task.trim())) throw new Error("Subagent task must not be blank");
		const [cwd, canonicalTasks] = await Promise.all([
			canonicalDirectory(parentCwd, parentCwd),
			Promise.all(tasks.map(async (task) => ({ ...task, cwd: await canonicalDirectory(task.cwd, parentCwd) }))),
		]);
		this.ensureCanStart(startSignal);
		for (const task of canonicalTasks) task.sessionCwd = pooledSessionCwd(parentCwd, cwd, task.cwd);
		await this.approveExternalWorkingDirectories(canonicalTasks, cwd, ctx, startSignal);
		if (verify) await verifyCanonicalDirectories([cwd, ...canonicalTasks.map((task) => task.cwd)], cwd);
		return { cwd, tasks: canonicalTasks };
	}

	private retain({ cwd, tasks }: { cwd: string; tasks: ResolvedSubagentTask[] }, signal?: AbortSignal): ManagedRun[] {
		this.ensureCanStart(this.dispatchSignal(signal));
		this.pruneRuns();
		return tasks.map((task) => {
			const run = this.createRun(this.createRunId(), task, cwd);
			this.runs.set(run.id, run);
			return run;
		});
	}

	async start(
		tasks: ResolvedSubagentTask[], parentCwd: string, ctx: ExtensionContext,
		onUpdate?: (snapshots: SubagentSnapshot[]) => void, signal?: AbortSignal,
	): Promise<SubagentSnapshot[]> {
		const runs = this.retain(await this.validateTasks(tasks, parentCwd, ctx, signal), signal);
		this.publishLiveCount();
		this.publishState();
		const update = () => onUpdate?.(runs.map((run) => run.snapshot()));
		for (const run of runs) run.setHooks({ ctx, onUpdate: update });
		update();
		const checkpoints = Promise.all(runs.map((run) => run.start()));
		const abort = () => {
			for (const run of runs) void run.cancel();
		};
		if (signal?.aborted) abort();
		else signal?.addEventListener("abort", abort, { once: true });
		try {
			return await checkpoints;
		} finally {
			signal?.removeEventListener("abort", abort);
		}
	}

	async continue(
		id: string,
		task: string,
		getAutoApproveMode: () => string,
		ctx: ExtensionContext,
		onUpdate?: (snapshots: SubagentSnapshot[]) => void,
		signal?: AbortSignal,
	): Promise<SubagentSnapshot> {
		this.ensureCanStart(this.shutdownController.signal);
		const run = this.continuableRun(id);
		if (!task.trim()) throw new Error("Subagent task must not be blank");
		if (signal?.aborted) return run.cancel();
		const abort = () => void run.cancel();
		signal?.addEventListener("abort", abort, { once: true });
		try {
			return await run.continue(task, getAutoApproveMode, { ctx, onUpdate: () => onUpdate?.([run.snapshot()]) });
		} finally {
			signal?.removeEventListener("abort", abort);
		}
	}

	// Avoid resolving saved sessions for retained children on every live UI update.
	activeSnapshots(): SubagentSnapshot[] {
		return [...this.runs.values()].filter((run) => run.isActive()).map((run) => run.snapshot(false));
	}

	activeCount(): number {
		let count = 0;
		for (const run of this.runs.values()) if (run.isActive()) count++;
		return count;
	}

	async cancelActive(): Promise<SubagentSnapshot[]> {
		return Promise.all([...this.runs.values()].filter((run) => run.isActive()).map((run) => run.cancel()));
	}

	liveCount(): number {
		let count = 0;
		for (const run of this.runs.values()) if (run.isLive()) count++;
		return count;
	}

	private publishLiveCount(): void {
		const count = this.liveCount();
		if (count === this.lastLiveCount) return;
		this.lastLiveCount = count;
		this.onLiveCountChange?.(count);
	}

	status(id?: string): SubagentSnapshot[] {
		return id ? [this.requireRun(id).snapshot()] : [...this.runs.values()].map((run) => run.snapshot());
	}

	consumeUsage(ids: string[]): UsageTotals {
		return sumUsage(ids.flatMap((id) => {
			const run = this.runs.get(id);
			return run ? [run.consumeUsage()] : [];
		}));
	}

	async cancel(id?: string): Promise<SubagentSnapshot[]> {
		const runs = id ? [this.requireRun(id)] : [...this.runs.values()].filter(run => canCancel(run.snapshot()));
		return Promise.all(runs.map((run) => run.cancel()));
	}

	async shutdown(): Promise<void> {
		this.shutdownController.abort();
		const results = await Promise.allSettled([...this.runs.values()].map((run) => run.suspend()));
		this.runs.clear();
		const failure = results.find((result) => result.status === "rejected");
		if (failure) throw failure.reason;
	}

	private requireRun(id: string): ManagedRun {
		const run = this.runs.get(id);
		if (!run) throw new Error(`Unknown subagent run: ${id}`);
		return run;
	}

	private createRunId(): string {
		let id: string;
		do id = `s${randomUUID().slice(0, 8)}`;
		while (this.runs.has(id));
		return id;
	}

	private pruneRuns(): void {
		const terminal = [...this.runs.entries()].filter(([, run]) => !run.isActive() && TERMINAL_STATUSES.has(run.snapshot().status));
		for (const [id] of terminal.slice(0, Math.max(0, this.runs.size - MAX_RETAINED_RUNS))) this.runs.delete(id);
	}

	private ensureCanStart(signal: AbortSignal): void {
		if (signal.aborted) throw new Error("Subagent start was cancelled");
	}

	private async approveExternalWorkingDirectories(
		tasks: ResolvedSubagentTask[],
		parentCwd: string,
		ctx: ExtensionContext,
		signal: AbortSignal,
	): Promise<void> {
		const externalTasks = tasks.filter(task => outside(parentCwd, task.cwd));
		if (!externalTasks.length) return;
		if (workerId()) throw new Error("Bakery subagent outside worker workspace");

		const directories = [...new Set(externalTasks.map((task) => task.cwd))];
		const directoryList = directories.map((path) => JSON.stringify(path)).join(", ");
		if (!ctx.hasUI) {
			throw new Error(`Subagent working directory requires user approval, but no user UI is available: ${directoryList}`);
		}

		const requestedRuns = externalTasks
			.map((task) => `- ${JSON.stringify(task.cwd)}\n  Task:\n${formatTaskForApproval(task.task)}`)
			.join("\n");
		const confirmed = await this.enqueueDialog(
			() => ctx.ui.confirm(
				"Subagent working directory approval required",
				`Allow ${externalTasks.length === 1 ? "this subagent" : "these subagents"} to use a working directory outside the parent's directory tree for this parent session, including follow-up tasks?\n\nParent working directory:\n${JSON.stringify(parentCwd)}\n\nRequested runs:\n${requestedRuns}`,
				{ signal },
			),
			signal,
		);
		if (!confirmed) {
			this.ensureCanStart(signal);
			throw new Error(`Subagent working directory was not approved: ${directoryList}`);
		}
	}

	private async enqueueDialog<T>(open: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		if (signal?.aborted) throw new Error("Subagent start was cancelled");
		let abort!: () => void;
		const cancelled = new Promise<never>((_resolve, reject) => {
			abort = () => reject(new Error("Subagent start was cancelled"));
			signal?.addEventListener("abort", abort, { once: true });
		});
		const route = this.dialogQueue.then(() => {
			if (signal?.aborted) throw new Error("Subagent start was cancelled");
			return Promise.race([open(), cancelled]);
		});
		this.dialogQueue = route.then(() => undefined, () => undefined);
		try { return await Promise.race([route, cancelled]); }
		finally { signal?.removeEventListener("abort", abort); }
	}

	private async enqueueUserUi(run: SubagentRun, request: RpcExtensionUIRequest): Promise<void> {
		const respond = run.uiResponder();
		const ctx = run.currentContext();
		if (request.method === "input" && request.title === sandboxTitle(run.token)) {
			const reply = (value: unknown) => respond({ type: "extension_ui_response", id: request.id, value: JSON.stringify(value) });
			if (!ctx || ctx.signal?.aborted || !run.isActive() || !this.options.sandbox) return reply(null);
			const { cwd, taskNumber } = run.snapshot(false);
			try {
				const root = workerId() && realpathSync(ctx.cwd);
				if (root && (realpathSync(cwd) !== cwd || outside(root, cwd))) return reply(null);
				const policy = this.options.sandbox.snapshot(root || cwd);
				reply({ ...policy, generation: `${run.id}:${taskNumber}:${policy.generation}` });
			} catch { reply(null); }
			return;
		}
		if (request.method === "input" && isGuidanceTitle(request.title, run.token)) {
			const policyRequest = parseGuidanceRequest(request.placeholder);
			try {
				if (ctx?.signal?.aborted) throw new GuidanceError("REQUEST_CANCELLED", "Session guidance request cancelled");
				if (!policyRequest || !ctx || !this.onGuidanceRequest) throw new GuidanceError("GUIDANCE_UNAVAILABLE", "Session guidance is unavailable");
				const policy = await this.onGuidanceRequest(policyRequest, ctx);
				respond({ type: "extension_ui_response", id: request.id, value: JSON.stringify({ ok: true, guidance: policy }) });
			} catch (error) {
				respond({ type: "extension_ui_response", id: request.id, value: JSON.stringify(guidanceFailure(error)) });
			}
			return;
		}
		if (workerId() && isDialogRequest(request)) {
			respond({ type: "extension_ui_response", id: request.id, cancelled: true });
			return;
		}
		if (!isDialogRequest(request)) return this.routeUserUi(run, request, ctx, respond);
		try { await this.enqueueDialog(() => this.routeUserUi(run, request, ctx, respond), ctx?.signal); }
		catch (error) { if (!ctx?.signal?.aborted) throw error; }
	}

	private async routeUserUi(run: SubagentRun, request: RpcExtensionUIRequest, ctx: ExtensionContext | undefined, respond: (response: Record<string, unknown>) => void): Promise<void> {
		if (ctx?.signal?.aborted) return;
		if (!isDialogRequest(request)) {
			if (request.method === "notify") {
				if (typeof request.message !== "string") return;
				const stat = parseAutoApproveStat(request.message, run.token);
				if (stat) {
					this.onAutoApproveStat?.(stat, run.id);
					return;
				}
				if (ctx?.hasUI) {
					ctx.ui.notify(`[subagent ${run.displayName}] ${request.message}`, request.notifyType ?? "info");
				}
			}
			return;
		}

		if (!ctx?.hasUI) {
			respond({ type: "extension_ui_response", id: request.id, cancelled: true });
			return;
		}

		const rawTitle = "title" in request ? request.title : "Subagent request";
		const approvalTitle = parseApprovalTitle(rawTitle, run.token);
		const title = approvalTitle === undefined
			? `[subagent ${run.displayName}] ${rawTitle}`
			: `[subagent ${run.displayName}] approval required\n\n${approvalTitle}`;
		const uiOptions = {
			...(ctx.signal ? { signal: ctx.signal } : {}),
			...("timeout" in request && request.timeout !== undefined ? { timeout: request.timeout } : {}),
		};

		if (request.method === "select") {
			const value = approvalTitle !== undefined && this.onApprovalRequest
				? await this.onApprovalRequest(ctx, title, request.options)
				: await ctx.ui.select(title, request.options, uiOptions);
			respond(
				value === undefined
					? { type: "extension_ui_response", id: request.id, cancelled: true }
					: { type: "extension_ui_response", id: request.id, value },
			);
			return;
		}
		if (request.method === "confirm") {
			const confirmed = await ctx.ui.confirm(title, request.message, uiOptions);
			respond({ type: "extension_ui_response", id: request.id, confirmed });
			return;
		}
		if (request.method === "input") {
			const value = await ctx.ui.input(title, request.placeholder, uiOptions);
			respond(
				value === undefined
					? { type: "extension_ui_response", id: request.id, cancelled: true }
					: { type: "extension_ui_response", id: request.id, value },
			);
			return;
		}
		if (request.method !== "editor") return;
		const value = ctx.signal ? await cancellableEditor(ctx, title, request.prefill, ctx.signal) : await ctx.ui.editor(title, request.prefill);
		respond(
			value === undefined
				? { type: "extension_ui_response", id: request.id, cancelled: true }
				: { type: "extension_ui_response", id: request.id, value },
		);
	}
}
