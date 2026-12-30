import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { StringDecoder } from "node:string_decoder";

const MAX_STDERR_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

export interface PiInvocation {
	command: string;
	argsPrefix: string[];
}

export type RpcEventHandler = (event: Record<string, any>) => Promise<void> | void;
export type RpcExitHandler = (error: Error | undefined) => void;

export function resolvePiInvocation(): PiInvocation {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && existsSync(currentScript)) {
		return { command: process.execPath, argsPrefix: [currentScript] };
	}

	const executable = basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(executable)) {
		return { command: process.execPath, argsPrefix: [] };
	}
	return { command: "pi", argsPrefix: [] };
}

export class RpcProcess {
	private process?: ChildProcessWithoutNullStreams;
	private readonly pending = new Map<
		string,
		{ resolve: (response: Record<string, any>) => void; reject: (error: Error) => void; timer: NodeJS.Timeout | undefined }
	>();
	private requestId = 0;
	private stderr = "";
	private eventQueue = Promise.resolve();
	private agentActive = false;
	private stopping = false;
	private stopPromise?: Promise<void>;
	private closed?: Promise<void>;

	constructor(
		private readonly invocation: PiInvocation,
		private readonly cwd: string,
		private readonly env: NodeJS.ProcessEnv,
		private readonly onEvent: RpcEventHandler,
		private readonly onExit: RpcExitHandler,
		private readonly isConcurrentEvent?: (event: Record<string, any>) => boolean,
	) {}

	get isAgentActive(): boolean { return this.agentActive; }

	async start(args: string[]): Promise<void> {
		await this.connect(args);
	}

	async connect(args: string[], options: { detached?: boolean; beforeExec?: (pid: number) => void; timeoutMs?: number } = {}) {
		if (this.process) throw new Error("RPC process already started");
		const argv = [this.invocation.command, ...this.invocation.argsPrefix, ...args];
		// EOF before registration must not leave an untracked worker running.
		if (options.beforeExec) argv.unshift("/bin/sh", "-c", 'read -r go && exec "$@"', "rpc");
		const child = spawn(argv[0], argv.slice(1), {
			cwd: this.cwd,
			env: this.env,
			shell: false,
			detached: options.detached,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.process = child;
		this.closed = new Promise((resolve) => child.once("close", () => resolve()));

		const decoder = new StringDecoder("utf8");
		let buffer = "";
		const processLine = (raw: string) => {
			const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
			if (!line) return;
			let event: Record<string, any>;
			try {
				event = JSON.parse(line) as Record<string, any>;
			} catch {
				return;
			}

			if (event.type === "response" && typeof event.id === "string") {
				const request = this.pending.get(event.id);
				if (request) {
					this.pending.delete(event.id);
					clearTimeout(request.timer);
					request.resolve(event);
					return;
				}
			}

			// Steering responses bypass the event queue, which may be awaiting UI.
			if (event.type === "agent_start") this.agentActive = true;
			if (event.type === "agent_settled") this.agentActive = false;

			// Internal policy exchanges must not wait behind an open approval dialog.
			const concurrent = this.isConcurrentEvent?.(event);
			const work = concurrent
				? Promise.resolve().then(() => this.onEvent(event))
				: this.eventQueue.then(() => this.onEvent(event));
			const handled = work.catch((error) => {
				this.fail(error instanceof Error ? error : new Error(String(error)));
			});
			if (!concurrent) this.eventQueue = handled;
		};

		child.stdout.on("data", (chunk: Buffer) => {
			buffer += decoder.write(chunk);
			while (true) {
				const newline = buffer.indexOf("\n");
				if (newline === -1) break;
				processLine(buffer.slice(0, newline));
				buffer = buffer.slice(newline + 1);
			}
		});
		child.stdout.on("end", () => {
			buffer += decoder.end();
			if (buffer) processLine(buffer);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			this.stderr += chunk.toString();
			if (Buffer.byteLength(this.stderr, "utf8") > MAX_STDERR_BYTES) {
				this.stderr = this.stderr.slice(-MAX_STDERR_BYTES);
			}
		});

		child.stdin.on("error", (error) => { if (!this.stopping) this.fail(error); });
		child.once("error", (error) => this.fail(new Error(`Could not start subagent: ${error.message}`)));
		child.once("close", (code, signal) => {
			const error =
				this.stopping || code === 0
					? undefined
					: new Error(
							`Subagent process exited (code=${code ?? "null"}, signal=${signal ?? "none"})${
								this.stderr ? `: ${this.stderr.trim()}` : ""
							}`,
						);
			this.rejectPending(error ?? new Error("Subagent process stopped"));
			this.onExit(error);
		});

		if (child.pid && options.beforeExec) {
			options.beforeExec(child.pid);
			child.stdin.write("go\n");
		}
		return (await this.send({ type: "get_state" }, options.timeoutMs)).data;
	}

	async send(command: Record<string, unknown>, timeoutMs: number | null = REQUEST_TIMEOUT_MS): Promise<Record<string, any>> {
		const child = this.process;
		if (!child || child.exitCode !== null || child.signalCode !== null || !child.stdin.writable) {
			throw new Error(`Subagent process is not running${this.stderr ? `: ${this.stderr.trim()}` : ""}`);
		}

		const id = `req_${++this.requestId}`;
		const message = `${JSON.stringify({ ...command, id })}\n`;
		return new Promise<Record<string, any>>((resolve, reject) => {
			const timer = timeoutMs === null ? undefined : setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Timed out waiting for RPC response to ${String(command.type)}`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			child.stdin.write(message, (error) => {
				if (!error) return;
				const request = this.pending.get(id);
				if (!request) return;
				this.pending.delete(id);
				clearTimeout(request.timer);
				request.reject(error);
			});
		}).then((response) => {
			if (!response.success) throw new Error(response.error || `RPC command ${String(command.type)} failed`);
			return response;
		});
	}

	async flushEvents(): Promise<void> {
		await this.eventQueue;
	}

	sendUiResponse(response: Record<string, unknown>): void {
		const child = this.process;
		if (!child || child.exitCode !== null || child.signalCode !== null || !child.stdin.writable) {
			throw new Error("Subagent process is not running");
		}
		child.stdin.write(`${JSON.stringify(response)}\n`);
	}

	async stop(graceMs?: number): Promise<void> {
		if (this.stopPromise) return this.stopPromise;
		const child = this.process;
		if (!child || !this.closed) return;
		this.stopping = true;
		const terminate = () => {
			if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		};
		let term: NodeJS.Timeout | undefined;
		if (graceMs === undefined) terminate();
		else {
			child.stdin.end();
			term = setTimeout(terminate, graceMs / 2);
		}
		const timer = setTimeout(() => {
			if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			if (graceMs === undefined) return;
			// Descendants can keep inherited pipes open after Pi exits.
			child.stdin.destroy();
			child.stdout.destroy();
			child.stderr.destroy();
		}, graceMs ?? 1_000);
		if (graceMs === undefined) return this.stopPromise = this.closed.finally(() => clearTimeout(timer));
		let deadline: NodeJS.Timeout;
		const timeout = new Promise<never>((_, reject) => {
			deadline = setTimeout(() => {
				child.unref();
				const error = new Error(`RPC process ${child.pid} did not exit after SIGKILL`);
				this.rejectPending(error);
				reject(error);
			}, graceMs + 1_000);
		});
		return this.stopPromise = Promise.race([this.closed, timeout]).finally(() => {
			clearTimeout(timer);
			clearTimeout(term);
			clearTimeout(deadline);
		});
	}

	private fail(error: Error): void {
		this.rejectPending(error);
		this.onExit(error);
	}

	private rejectPending(error: Error): void {
		for (const request of this.pending.values()) {
			clearTimeout(request.timer);
			request.reject(error);
		}
		this.pending.clear();
	}
}
