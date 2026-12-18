import { fork, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { toolTempDir } from "./temp.ts";

const managerPath = fileURLToPath(new URL("./manager.mjs", import.meta.url));
const closedError = () => new Error("Sandbox runtime is closed");

type Pending = {
	expected: "wrapped" | "released";
	resolve: (command?: string) => void;
	reject: (error: Error) => void;
};

export interface Wrapper {
	command: string;
	deniedPaths?: string[];
	release(): void;
}

class Manager {
	private readonly child: ChildProcess;
	private readonly ready: Promise<void>;
	private readonly pending = new Map<number, Pending>();
	private readonly active = new Map<number, Wrapper>();
	private nextId = 0;
	private reservations = 0;
	private stopping = false;
	private failure?: Error;

	constructor(cwd: string, runtimeModule: URL | undefined, startupTimeoutMs: number) {
		const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CODE_TMPDIR: toolTempDir() };
		// Relative Node preloads would run outside the sandbox in the policy cwd.
		delete env.NODE_OPTIONS;
		this.child = fork(managerPath, runtimeModule ? [cwd, runtimeModule.href] : [cwd], {
			cwd, detached: true, execArgv: [], env, stdio: ["ignore", "ignore", "ignore", "ipc"],
		});
		this.child.unref();
		this.ready = new Promise<void>((resolve, reject) => {
			const fail = (message: string) => {
				this.failure ??= new Error(`Sandbox manager (${cwd}): ${message}`);
				clearTimeout(timer);
				reject(this.failure);
				for (const request of this.pending.values()) request.reject(this.failure);
				this.pending.clear();
			};
			const timer = setTimeout(() => {
				fail("startup timed out");
				// No wrapper can have been issued before readiness.
				this.requestStop();
				const child = this.child;
				const kill = setTimeout(() => {
					if (child.pid && child.exitCode === null && child.signalCode === null) {
						try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
					}
				}, 2_000);
				kill.unref();
			}, startupTimeoutMs);
			this.child.on("error", (error) => fail(error.message));
			this.child.once("disconnect", () => fail("connection lost"));
			this.child.once("exit", (code, signal) => fail(`exited (${signal ?? code})`));
			this.child.on("message", (message) => {
				const reply = message as { type?: string; id?: number; command?: string; error?: string; path?: string } | null;
				if (reply?.type === "ready") {
					clearTimeout(timer);
					resolve();
					this.updateRef();
				} else if (reply?.type === "fatal") {
					// Keep accepting replies and releasing issued wrappers on this channel.
					this.failure ??= new Error(`Sandbox manager (${cwd}): ${reply.error ?? "unavailable"}`);
					clearTimeout(timer);
					reject(this.failure);
				} else if (typeof reply?.id === "number") {
					if (reply.type === "denied") {
						const wrapper = this.active.get(reply.id);
						if (wrapper) {
							wrapper.deniedPaths ??= [];
							if (reply.path) wrapper.deniedPaths.push(reply.path);
						}
						return;
					}
					const request = this.pending.get(reply.id);
					if (!request) return;
					this.pending.delete(reply.id);
					if (reply.type === "error") request.reject(new Error(`Sandbox manager (${cwd}): ${reply.error}`));
					else if (reply.type === request.expected) request.resolve(reply.command);
					else request.reject(new Error("Invalid sandbox manager response"));
				}
			});
		});
	}

	async start(): Promise<void> {
		await this.ready;
		this.check();
	}

	async wrap(filesystem: unknown, command: string, shell: string): Promise<Wrapper> {
		await this.start();
		this.reservations++;
		this.updateRef();
		const id = ++this.nextId;
		let issued = false;
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			this.active.delete(id);
			const cleanup = async () => {
				try {
					if (issued && this.child.connected) await this.request({ type: "release", id }, "released");
				} finally {
					this.reservations--;
					this.updateRef();
					if (this.stopping && this.reservations === 0) this.requestStop();
				}
			};
			void cleanup().catch(() => this.failCleanup());
		};
		try {
			this.check();
			const wrapped = await this.request({ type: "wrap", id, filesystem, command, shell }, "wrapped");
			issued = true;
			this.check();
			if (!wrapped) throw new Error("Sandbox manager returned no wrapper");
			const wrapper = { command: wrapped, release };
			this.active.set(id, wrapper);
			return wrapper;
		} catch (error) {
			release();
			throw this.failure ?? error;
		}
	}

	close(): void {
		this.stopping = true;
		if (this.reservations === 0) this.requestStop();
	}

	private check(): void {
		if (this.failure) throw this.failure;
		if (this.stopping) throw closedError();
		if (!this.child.connected || this.child.exitCode !== null || this.child.signalCode !== null) {
			throw new Error("Sandbox manager connection lost");
		}
	}

	private request(message: { type: string; id: number; filesystem?: unknown; command?: string; shell?: string }, expected: Pending["expected"]): Promise<string | undefined> {
		return new Promise((resolve, reject) => {
			this.pending.set(message.id, { expected, resolve, reject });
			const failed = (error: unknown) => {
				this.pending.delete(message.id);
				reject(error);
			};
			try {
				this.child.send(message, (error) => { if (error) failed(error); });
			} catch (error) {
				failed(error);
			}
		});
	}

	private updateRef(): void {
		if (this.reservations) this.child.channel?.ref();
		else this.child.channel?.unref();
	}

	private requestStop(): void {
		if (this.child.connected) this.child.send({ type: "stop" }, () => {});
	}

	private failCleanup(): void {
		this.failure ??= new Error("Sandbox manager could not release a wrapper");
	}
}

export class SandboxRuntime {
	private readonly managers = new Map<string, Manager>();
	private closed = false;

	constructor(private readonly options: { runtimeModule?: URL; startupTimeoutMs?: number } = {}) {}

	async start(cwd: string): Promise<void> {
		await this.manager(cwd).start();
	}

	async wrap(cwd: string, filesystem: unknown, command: string, shell = "/bin/bash"): Promise<Wrapper> {
		return this.manager(cwd).wrap(filesystem, command, shell);
	}

	close(): void {
		this.closed = true;
		for (const manager of this.managers.values()) manager.close();
	}

	private manager(cwd: string): Manager {
		if (this.closed) throw closedError();
		// SRT can unlink another Linux manager's live deny mount points.
		if (process.platform !== "darwin" && !this.options.runtimeModule) {
			throw new Error("Filesystem sandboxing is only available on macOS; refusing to run unsandboxed");
		}
		if (process.release.name !== "node" || process.versions.bun) throw new Error("Sandbox manager requires a Node.js Pi installation");
		if (!isAbsolute(cwd)) throw new Error("Sandbox manager requires an absolute policy cwd");
		const canonical = realpathSync.native(cwd);
		let manager = this.managers.get(canonical);
		if (!manager) {
			manager = new Manager(canonical, this.options.runtimeModule, this.options.startupTimeoutMs ?? 30_000);
			this.managers.set(canonical, manager);
		}
		return manager;
	}
}
