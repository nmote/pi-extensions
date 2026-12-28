import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { backlogDir } from "../exts/backlog/store.ts";
import { RpcProcess } from "../exts/background-tasks/subagents/rpc.ts";

export interface LaunchOptions {
	id: string;
	mode: "task" | "answer";
	cwd: string;
	repo: string;
	session: string;
	prompt: string;
	onEvent(event: Record<string, any>): void;
}

type Outcome = "suspended" | "finished" | "answered" | "paused" | "interrupted";
export interface Worker {
	done: Promise<Outcome>;
	interrupt(): Promise<void>;
	pause(): Promise<void>;
	steer(text: string): Promise<void>;
}

const extensions = [
	"agent-config", "auto-approve", "autonomous", "backlog", "compaction-model", "fast-mode",
	"model-list", "session-memory", "background-tasks", "web",
];
const entry = (name: string) => resolve(import.meta.dirname, "../exts", name, "index.ts");
const marker = () => join(getAgentDir(), "bakery", "worker.pid");

// Pi leads a separate process group. A surviving subagent also blocks dispatch.
export async function assertNoSurvivors(): Promise<void> {
	const path = marker();
	let pid: number;
	try {
		pid = Number(readFileSync(path, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`Invalid worker PID in ${path}`);
	try {
		process.kill(-pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		unlinkSync(path);
		return;
	}
	throw new Error(`Bakery worker group ${pid} is still running. Inspect it before restarting (${path}).`);
}

interface Fixture {
	cli?: string;
	extension?: string;
	timeoutMs?: number;
}

export function launch(opts: LaunchOptions, fixture: Fixture = {}): Worker {
	const trusted = extensions.map(entry);
	if (fixture.extension) trusted.unshift(resolve(fixture.extension));
	const env = {
		...process.env, BAKERY_ID: opts.id, BAKERY_MODE: opts.mode, BAKERY_SESSION: opts.session,
		BAKERY_ROOT: opts.repo, BAKERY_EXTENSIONS: JSON.stringify(trusted),
		PI_CODING_AGENT_DIR: resolve(getAgentDir()), PI_BACKLOG_DIR: resolve(backlogDir()), PWD: opts.cwd,
	};
	const invocation = fixture.cli ? { command: process.execPath, argsPrefix: [fixture.cli] } : { command: "pi", argsPrefix: [] };
	const sessions = resolve(getAgentDir(), "bakery", "sessions");
	const args = ["--mode", "rpc", "--session-dir", sessions, "--session-id", opts.session,
		"--no-approve", "--no-mcp", "-ne", ...[...trusted, entry("bakery")].flatMap(path => ["-e", path])];
	const timeout = fixture.timeoutMs ?? 30_000;
	let ready = false;
	let armed = false;
	let prompted = false;
	let waiting = false;
	let pausing = false;
	let closed = false;
	let registered = false;
	let terminal: Outcome | undefined;
	let providerError: string | undefined;
	let heartbeat: NodeJS.Timeout | undefined;
	let complete!: (result: Outcome | Error) => void;
	const result = new Promise<Outcome | Error>(resolve => { complete = resolve; });
	function end(outcome: Outcome | Error) {
		if (closed) return;
		closed = true;
		clearTimeout(heartbeat);
		complete(outcome);
	}
	function fail(error: unknown) {
		end(error instanceof Error ? error : new Error(String(error)));
	}

	function event(e: Record<string, any>) {
		if (e.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(e.method)) {
			rpc.sendUiResponse({ type: "extension_ui_response", id: e.id, cancelled: true });
		}
		opts.onEvent(e);
		if (closed) return;
		if (e.type === "extension_error") throw new Error(`${e.extensionPath}: ${e.error}`);
		if (e.type === "extension_ui_request") {
			if (e.method === "setStatus" && e.statusKey === "autonomous") armed = !!e.statusText;
			if (e.method !== "notify" || !e.message?.startsWith("bakery:")) return;
			const notice = JSON.parse(e.message.slice("bakery:".length));
			switch (notice.type) {
				case "ready": ready = true; break;
				case "failure": throw new Error(notice.reason);
				case "waiting": waiting = true; break;
				case "finished": case "suspended": case "answered":
					if (!prompted || (notice.type === "answered") !== (opts.mode === "answer")) {
						throw new Error(`Unexpected worker outcome: ${notice.type}`);
					}
					terminal = notice.type;
			}
		}
		if (e.type === "message_end" && e.message?.role === "assistant") providerError = e.message.errorMessage;
		if (e.type === "agent_settled") {
			if (terminal) end(terminal);
			else if (e.aborted) fail("Worker aborted unexpectedly");
			else if (waiting) waiting = false;
			else if (pausing) end("paused");
			else fail(providerError || "Worker settled without a Bakery result");
		}
	}

	const rpc = new RpcProcess(invocation, opts.cwd, env, event, error => fail(error ?? "Pi exited unexpectedly"));
	const send = (type: string, message?: string) => rpc.send({ type, message }, timeout);
	async function check() {
		await send("get_state");
		if (!closed) heartbeat = setTimeout(() => check().catch(fail), timeout);
	}
	async function command(message: string) {
		const response = await send("prompt", message);
		await rpc.flushEvents();
		if (response.data?.disposition !== "handled") throw new Error(`Pi did not handle ${message}`);
	}
	async function start() {
		await assertNoSurvivors();
		if (closed) return;
		const state = await rpc.connect(args, {
			detached: true, timeoutMs: timeout,
			onSpawn(pid) {
				const path = marker();
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, String(pid), { flag: "wx", mode: 0o600 });
				registered = true;
			},
		});
		await rpc.flushEvents();
		if (closed) return;
		if (!ready) throw new Error("Bakery companion did not confirm worker readiness");
		if (state?.sessionId !== opts.session || !state.sessionFile || dirname(state.sessionFile) !== sessions) {
			throw new Error(`Unexpected Pi session: ${state?.sessionFile}`);
		}
		if (!state.model) throw new Error("Pi has no model configured");
		if (opts.mode === "task") {
			await command("/autonomous");
			if (!armed) throw new Error("Pi failed to enable autonomy");
		}
		if (closed) return;
		prompted = true;
		const response = await send("prompt", `Bakery #${opts.id}:\n${opts.prompt}`);
		if (response.data?.disposition !== "started") throw new Error("Pi did not start the task prompt");
		if (!closed) heartbeat = setTimeout(() => check().catch(fail), timeout);
	}
	const started = start().catch(fail);
	const done = result.then(async outcome => {
		if (registered && (outcome instanceof Error || outcome === "interrupted")) {
			await rpc.send({ type: "clear_queue" }, 1_000).catch(() => {});
			await rpc.send({ type: "abort" }, 1_000).catch(() => {});
		}
		await rpc.stop(3_000);
		if (registered) await assertNoSurvivors();
		if (outcome instanceof Error) throw outcome;
		return outcome;
	});
	return {
		done,
		async interrupt() {
			end("interrupted");
			await done;
		},
		async pause() {
			if (closed || terminal || pausing) return;
			pausing = true;
			if (!prompted) return end("paused");
			try {
				await command("/pause");
				if (armed) throw new Error("Pi failed to pause autonomy");
				if (!closed && !terminal) await send("steer", "A dependency is blocking this task. Stop work, record progress and end the turn.");
			} catch (error) { fail(error); }
		},
		async steer(text) {
			await started;
			if (!closed && !terminal && !pausing) await send("steer", `Bakery update:\n${text}`).catch(fail);
		},
	};
}
