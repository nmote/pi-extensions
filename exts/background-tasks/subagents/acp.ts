import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { toolTempDir } from "../../sandbox/temp.ts";
import { buildLaunchCommand, SandboxLaunchRefused, type Launch, type SandboxAccess } from "./vibe-sandbox.ts";

export const ACP_PROTOCOL_VERSION = 1;

export function encodeAcpMessage(message: Record<string, unknown>): string {
	const json = JSON.stringify(message);
	if (typeof json !== "string" || json.includes("\n")) throw new Error("Invalid ACP message framing");
	return `${json}\n`;
}

export function createAcpLineParser(onMessage: (message: Record<string, any>) => void): {
	push(chunk: Buffer | string): void;
	end(): void;
} {
	const decoder = new StringDecoder("utf8");
	let buffer = "";
	function parse(line: string): void {
		let value: unknown;
		try { value = JSON.parse(line); } catch { return; }
		if (value && typeof value === "object" && !Array.isArray(value)) onMessage(value);
	}
	return {
		push(chunk) {
			buffer += decoder.write(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
			let start = 0;
			for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n", start)) {
				parse(buffer.slice(start, newline));
				start = newline + 1;
			}
			buffer = buffer.slice(start);
		},
		end() {
			parse(buffer + decoder.end());
			buffer = "";
		},
	};
}

export interface AcpPermissionOption { optionId: string; name: string; kind: string }
export interface AcpPermissionRequest { id: number | string; sessionId: string; toolCallId: string; options: AcpPermissionOption[] }
export type AcpPermissionOutcome = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
export interface AcpUpdateNotification { sessionId: string; update: Record<string, any> }
export interface AcpClientHandlers {
	onUpdate?: (n: AcpUpdateNotification) => void | Promise<void>;
	onPermissionRequest?: (req: AcpPermissionRequest) => Promise<AcpPermissionOutcome>;
	onExit?: (error: Error | undefined) => void;
}
export interface AcpClientOptions {
	command: string;
	args?: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	handlers: AcpClientHandlers;
	/** Overrides every request deadline, including session/prompt. */
	requestTimeoutMs?: number;
	maxStderrBytes?: number;
	/** Optional sandbox access; wraps prepare/authorize/spawn/release around every start. */
	access?: SandboxAccess;
}
export interface AcpConfigOption { id: string; name?: string; category?: string; type: string; currentValue: unknown; options?: unknown }
export interface AcpInitializeResult {
	protocolVersion: number;
	agentCapabilities: Record<string, any>;
	agentInfo?: { name?: string; title?: string; version?: string };
	authMethods?: unknown[];
}
export interface AcpSessionResult { sessionId: string; modes?: unknown; configOptions?: AcpConfigOption[] }

function findExecutable(name: string, env: NodeJS.ProcessEnv): string | undefined {
	let installed = false;
	for (const directory of env.PATH?.split(delimiter) ?? []) {
		const command = resolve(directory, name);
		try {
			if (!statSync(command, { throwIfNoEntry: false })?.isFile()) continue;
			installed = true;
			accessSync(command, constants.X_OK);
			return command;
		} catch { /* Try the next directory. */ }
	}
	if (installed) throw new Error(`${name} is not executable.`);
	return undefined;
}

export function findVibeAcpCommand(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const command = findExecutable("vibe-acp", env);
	if (!command && findExecutable("vibe", env)) throw new Error("Found Vibe but not vibe-acp. Check your installation and PATH.");
	return command;
}

export function resolveVibeAcpCommand(env: NodeJS.ProcessEnv = process.env): string {
	const command = findVibeAcpCommand(env);
	if (!command) throw new Error("Install Mistral Vibe and ensure vibe-acp is on PATH.");
	return command;
}

export function findConfigOption(options: AcpConfigOption[] | undefined, match: { id?: string; category?: string }): AcpConfigOption | undefined {
	return (match.id === undefined ? undefined : options?.find((option) => option.id === match.id))
		?? (match.category === undefined ? undefined : options?.find((option) => option.category === match.category));
}

export function selectOptionValues(option: AcpConfigOption | undefined): string[] {
	const values = (entries: unknown): string[] => Array.isArray(entries)
		? entries.flatMap((entry) => typeof entry?.value === "string" ? [entry.value] : values(entry?.options))
		: [];
	return values(option?.options);
}

export function outcomeForOptionId(options: AcpPermissionOption[], optionId: string | undefined): AcpPermissionOutcome {
	return optionId !== undefined && options.some((option) => option.optionId === optionId)
		? { outcome: "selected", optionId }
		: { outcome: "cancelled" };
}

type PendingRequest = { resolve: (result: any) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout };
type Interaction = { sessionId?: string; cancel: () => void };

export class AcpClient {
	private child?: ChildProcessWithoutNullStreams;
	private readonly pending = new Map<number | string, PendingRequest>();
	private readonly interactions = new Set<Interaction>();
	private readonly cancelledSessions = new Set<string>();
	private nextId = 0;
	private queue = Promise.resolve();
	private stderr = Buffer.alloc(0);
	private finished = false;
	private stopRequested = false;
	private stopPromise?: Promise<void>;
	private closed?: Promise<void>;
	private capabilities?: Record<string, any>;
	private launch?: Launch;

	constructor(private readonly options: AcpClientOptions) {}

	/** Roots for the sandbox wrapper; set before start(). */
	launchRoots?: { readRoots?: string[]; writeRoots?: string[] };

	/** Policy generation of the live launch, if sandboxed through access. */
	get launchGeneration(): string | undefined { return this.launch?.generation; }

	private releaseLaunch(): void {
		this.launch?.release();
		this.launch = undefined;
	}

	async start(): Promise<AcpInitializeResult> {
		if (this.child) throw new Error("ACP process already started");
		const access = this.options.access;
		if (access) {
			try {
				const launch = await access.prepare(this.options.cwd, buildLaunchCommand(this.options.command, this.options.args ?? []), {
					readRoots: this.launchRoots?.readRoots,
					writeRoots: this.launchRoots?.writeRoots,
				});
				this.launch = launch;
				// Authorize immediately before spawn, including when disabled.
				await launch.authorize();
				if (!launch.sandboxed && !access.nativePreview()) {
					throw new SandboxLaunchRefused("sandbox enforcement is unavailable and native preview is not permitted");
				}
			} catch (error) {
				this.releaseLaunch();
				throw error instanceof SandboxLaunchRefused ? error
					: new SandboxLaunchRefused(error instanceof Error ? error.message : String(error), { cause: error });
			}
		}
		// stop() may have been called while prepare/authorize was in flight; it
		// returns early without a child, so latch here: never spawn, release the
		// wrapper that arrived after the cancellation.
		if (this.stopRequested) {
			this.releaseLaunch();
			throw new Error("ACP client was stopped before the process spawned");
		}
		const launch = this.launch;
		try {
			const child = launch?.sandboxed
				? spawn("/bin/sh", ["-c", launch.command], {
					cwd: this.options.cwd, env: this.options.env, shell: false, stdio: ["pipe", "pipe", "pipe"],
				})
				: spawn(this.options.command, this.options.args ?? [], {
					cwd: this.options.cwd, env: { ...this.options.env, TMPDIR: toolTempDir() }, shell: false, stdio: ["pipe", "pipe", "pipe"],
				});
			this.child = child;
			this.closed = new Promise((resolve) => child.once("close", () => resolve()));
			const parser = createAcpLineParser((message) => this.receive(message));
			child.stdout.on("data", parser.push);
			child.stdout.on("end", parser.end);
			const limit = Math.max(0, this.options.maxStderrBytes ?? 64 * 1024);
			child.stderr.on("data", (chunk: Buffer) => {
				if (limit === 0) return;
				this.stderr = chunk.length >= limit ? Buffer.from(chunk.subarray(-limit))
					: Buffer.concat([this.stderr.subarray(Math.max(0, this.stderr.length + chunk.length - limit)), chunk]);
			});
			child.stdin.on("error", () => {
				if (this.child?.pid && !this.stopPromise) this.fail(new Error(this.diagnostic("Could not write to vibe-acp")));
			});
			child.on("error", (error: NodeJS.ErrnoException) => {
				// A failed spawn never exits; the close handler covers real exits.
				if (child.pid === undefined) this.releaseLaunch();
				this.fail(new Error(this.diagnostic(error.code === "ENOENT"
					? "Could not start vibe-acp. Install Mistral Vibe and ensure vibe-acp is on PATH."
					: "Could not run vibe-acp")));
			});
			child.once("close", (code, signal) => {
				this.releaseLaunch();
				this.finish(this.stopPromise || code === 0 ? undefined : new Error(this.diagnostic(
					`vibe-acp exited (code=${code ?? "null"}, signal=${signal ?? "none"})`,
				)));
			});
		} catch {
			this.releaseLaunch();
			const error = new Error("Could not start vibe-acp");
			this.finish(error);
			throw error;
		}
		try {
			const result = await this.request<AcpInitializeResult>("initialize", {
				protocolVersion: ACP_PROTOCOL_VERSION,
				clientCapabilities: {},
				clientInfo: { name: "pi", version: "1.6.0" },
			});
			if (result?.protocolVersion !== ACP_PROTOCOL_VERSION) {
				throw new Error("Incompatible ACP protocol version; update vibe-acp to a version that supports ACP v1.");
			}
			this.capabilities = result.agentCapabilities;
			return result;
		} catch (error) {
			await this.stop();
			throw error;
		}
	}

	/** timeoutMs: undefined uses the default, null disables the deadline. */
	async request<T = any>(method: string, params: unknown, timeoutMs?: number | null): Promise<T> {
		const timeout = timeoutMs === undefined ? this.options.requestTimeoutMs ?? 30_000 : timeoutMs;
		const id = ++this.nextId;
		const message = encodeAcpMessage({ jsonrpc: "2.0", id, method, params });
		return new Promise<T>((resolve, reject) => {
			const timer = timeout === null ? undefined : setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(this.diagnostic(`Timed out waiting for ACP response to ${method}`)));
			}, timeout);
			this.pending.set(id, { resolve, reject, timer });
			this.write(message).catch((error) => {
				if (this.pending.delete(id)) {
					if (timer) clearTimeout(timer);
					reject(error);
				}
			});
		});
	}

	async newSession(params: {
		cwd: string;
		mcpServers?: unknown[];
		systemPrompt?: { mode: string; content: { type: "text"; text: string }[] };
	}): Promise<AcpSessionResult> {
		const { cwd, mcpServers = [], systemPrompt } = params;
		return this.request("session/new", {
			cwd, mcpServers, ...(this.capabilities?.sessionCapabilities?.systemPrompt && systemPrompt ? { systemPrompt } : {}),
		});
	}

	async loadSession({ sessionId, cwd, mcpServers = [] }: { sessionId: string; cwd: string; mcpServers?: unknown[] }): Promise<AcpSessionResult> {
		const result = await this.request<Omit<AcpSessionResult, "sessionId">>("session/load", { sessionId, cwd, mcpServers });
		await this.queue;
		return { ...result, sessionId };
	}

	async setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<AcpConfigOption[]> {
		const result = await this.request<{ configOptions: AcpConfigOption[] }>("session/set_config_option", { sessionId, configId, value });
		return result.configOptions;
	}

	async prompt(sessionId: string, text: string): Promise<{ stopReason: string; usage?: unknown }> {
		this.cancelledSessions.delete(sessionId);
		// No deadline by default: a turn may block on a human permission answer for
		// arbitrarily long. Process death is reported via the exit handler, which
		// rejects pending requests, so a hung agent is still caught on exit.
		const result = await this.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] },
			this.options.requestTimeoutMs ?? null);
		await this.queue;
		return result;
	}

	async cancelSession(sessionId: string): Promise<void> {
		this.cancelledSessions.add(sessionId);
		// Write cancellation before resolving the agent's pending dialogs.
		const sent = this.send({ method: "session/cancel", params: { sessionId } });
		for (const interaction of this.interactions) {
			if (interaction.sessionId === sessionId) interaction.cancel();
		}
		await sent;
	}

	async stop(): Promise<void> {
		this.stopRequested = true;
		if (this.stopPromise) return this.stopPromise;
		const child = this.child;
		if (!child || !this.closed) return;
		let timer: NodeJS.Timeout | undefined;
		if (child.pid && child.exitCode === null && child.signalCode === null) {
			child.kill("SIGTERM");
			timer = setTimeout(() => child.kill("SIGKILL"), 1_000);
		}
		return this.stopPromise = this.closed.then(async () => {
			clearTimeout(timer);
			await this.queue;
		});
	}

	private receive(message: Record<string, any>): void {
		if (message.jsonrpc !== "2.0") return;
		const { id, method, params } = message;
		const hasId = typeof id === "number" || typeof id === "string";
		if (!hasId && method === "session/update" && typeof params?.sessionId === "string" && params.update && typeof params.update === "object") {
			this.enqueue(() => this.options.handlers.onUpdate?.({ sessionId: params.sessionId, update: params.update }), true);
			return;
		}
		if (this.finished) return;
		if (typeof method !== "string") {
			const pending = hasId ? this.pending.get(id) : undefined;
			if (!pending) return;
			this.pending.delete(id);
			if (pending.timer) clearTimeout(pending.timer);
			if (message.error) {
				const { code, message: description } = message.error;
				const text = typeof description === "string" ? description : "ACP request failed";
				pending.reject(Object.assign(new Error(this.diagnostic(text).slice(0, 500)), { code }));
			} else pending.resolve(message.result);
			return;
		}
		if (!hasId) return;
		if (method === "session/request_permission") {
			const { sessionId, toolCall, options } = params ?? {};
			const cancelled: AcpPermissionOutcome = { outcome: "cancelled" };
			this.interact(id, sessionId, { outcome: cancelled }, async () => {
				if (typeof sessionId !== "string" || typeof toolCall?.toolCallId !== "string" || !Array.isArray(options)
					|| !options.every((option) => typeof option?.optionId === "string" && typeof option.name === "string" && typeof option.kind === "string")) {
					return { outcome: cancelled };
				}
				const outcome = await this.options.handlers.onPermissionRequest?.({ id, sessionId, toolCallId: toolCall.toolCallId, options });
				return { outcome: outcome?.outcome === "selected" ? outcomeForOptionId(options, outcome.optionId) : cancelled };
			});
		} else if (method === "elicitation/create") {
			this.send({ id, result: { action: "decline" } }).catch(() => {});
		} else {
			this.send({ id, error: { code: -32601, message: "Method not found" } }).catch(() => {});
		}
	}

	private enqueue(work: () => void | Promise<void>, drain = false): void {
		this.queue = this.queue.then(() => { if (drain || !this.finished) return work(); }).catch(() => {
			this.fail(new Error(this.diagnostic("ACP event handling failed")));
		});
	}

	private interact<T>(id: number | string, sessionId: string | undefined, cancelled: T, handler: () => Promise<T>): void {
		let done = false;
		let settle!: () => void;
		const settled = new Promise<void>((resolve) => { settle = resolve; });
		const respond = (result: T) => {
			if (done) return;
			done = true;
			this.interactions.delete(interaction);
			if (!this.finished) this.send({ id, result }).catch(() => {});
			settle();
		};
		const interaction = { sessionId, cancel: () => respond(cancelled) };
		this.interactions.add(interaction);
		if (sessionId !== undefined && this.cancelledSessions.has(sessionId)) {
			interaction.cancel();
			return;
		}
		this.enqueue(() => {
			if (!done) handler().then(respond, interaction.cancel);
			return settled;
		});
	}

	private async send(message: Record<string, unknown>): Promise<void> {
		return this.write(encodeAcpMessage({ jsonrpc: "2.0", ...message }));
	}

	private async write(message: string): Promise<void> {
		const child = this.child;
		if (this.finished || !child || child.exitCode !== null || child.signalCode !== null || !child.stdin.writable) {
			throw new Error(this.diagnostic("ACP process is not running"));
		}
		await new Promise<void>((resolve, reject) => {
			child.stdin.write(message, (error) => error ? reject(new Error(this.diagnostic("Could not write to vibe-acp"))) : resolve());
		});
	}

	private diagnostic(message: string): string {
		return this.stderr.length ? `${message}: stderr captured (${this.stderr.length} bytes, withheld)` : message;
	}

	private fail(error: Error): void {
		this.finish(error);
		void this.stop();
	}

	private finish(error: Error | undefined): void {
		if (this.finished) return;
		this.finished = true;
		for (const { timer, reject } of this.pending.values()) {
			if (timer) clearTimeout(timer);
			reject(error ?? new Error(this.diagnostic("ACP process stopped")));
		}
		this.pending.clear();
		for (const interaction of this.interactions) interaction.cancel();
		this.options.handlers.onExit?.(error);
	}
}
