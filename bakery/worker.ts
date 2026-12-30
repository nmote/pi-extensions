import { lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import type { BacklogStore } from "../exts/backlog/store.ts";
import { RpcProcess } from "../exts/background-tasks/subagents/rpc.ts";
import { assertStoreAvailable } from "../exts/bakery/availability.ts";
import { assertTaskStopped, beginRun, finishRun, pauseRun, recordGroup } from "../exts/shared/bakery-groups.ts";
import { writeSession } from "../exts/worktrees/sessions.ts";
import type { deliveryMode } from "./model.ts";
import { windDown } from "./prompt.ts";
import { envelope, parseHeader } from "./protocol.ts";

export { acquireScheduler, assertTaskStopped } from "../exts/shared/bakery-groups.ts";

export interface LaunchOptions {
	store: BacklogStore;
	id: string;
	cwd: string;
	physical: string;
	managed: { token: string };
	sessionFile?: string;
	repo: string;
	delivery: ReturnType<typeof deliveryMode>;
	target: string;
	session: string;
	prompt: string;
	onEvent(event: Record<string, any>): void;
}

type Outcome = "suspended" | "finished" | "paused" | "interrupted";
export interface Worker {
	done: Promise<Outcome>;
	interrupt(): Promise<void>;
	pause(explicit?: boolean): Promise<void>;
	steer(text: string): Promise<void>;
}

const extensions = [
	"agent-config", "auto-approve", "autonomous", "backlog", "compaction-model", "fast-mode",
	"model-list", "session-memory", "background-tasks", "web", "bakery",
];
const entry = (name: string) => resolve(import.meta.dirname, "../exts", name, "index.ts");

interface Fixture {
	cli?: string;
	extension?: string;
	timeoutMs?: number;
}

export function launch(opts: LaunchOptions, fixture: Fixture = {}): Worker {
	const trusted = extensions.map(entry);
	if (fixture.extension) trusted.unshift(resolve(fixture.extension));
	const env: NodeJS.ProcessEnv = {
		...process.env, BAKERY_ID: opts.id, BAKERY_MODE: "task", BAKERY_SESSION: opts.session,
		BAKERY_DELIVERY: opts.delivery, BAKERY_TARGET: opts.target,
		BAKERY_ROOT: opts.repo, BAKERY_EXTENSIONS: JSON.stringify(trusted), BAKERY_WORKTREE_TOKEN: opts.managed.token,
		PI_CODING_AGENT_DIR: resolve(getAgentDir()), PI_BACKLOG_DIR: resolve(opts.store.dir), PWD: opts.cwd,
	};
	const invocation = fixture.cli ? { command: process.execPath, argsPrefix: [fixture.cli] } : { command: "pi", argsPrefix: [] };
	const sessions = resolve(getAgentDir(), "bakery", "sessions");
	function sessionPath() {
		if (realpathSync(opts.cwd) !== opts.physical) throw new Error(`Workspace changed: ${opts.cwd}`);
		if (opts.sessionFile) {
			if (!lstatSync(opts.sessionFile).isFile() || SessionManager.findById(opts.cwd, opts.session, sessions) !== opts.sessionFile) {
				throw new Error(`Unexpected Pi session: ${opts.sessionFile}`);
			}
			return opts.sessionFile;
		}
		return writeSession(SessionManager.create(opts.cwd, sessions, { id: opts.session }));
	}
	const timeout = fixture.timeoutMs ?? 30_000;
	let ready = false;
	let armed = false;
	let prompted = false;
	let waiting = false;
	let pausing: "dependency" | "explicit" | undefined;
	let windDownReceived = false;
	let compacting = false;
	let closed = false;
	let runDir: string | undefined;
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
		if (closed) return;
		if (compacting) {
			opts.onEvent({ type: "pause_compaction_failed", error: String(error) });
			return end("paused");
		}
		end(error instanceof Error ? error : new Error(String(error)));
	}

	async function refreshCost() {
		const stats = await rpc.send({ type: "get_session_stats" }, Math.min(timeout, 1_000)).catch(() => undefined);
		if (!closed) opts.onEvent({ type: "session_cost", cost: stats?.data?.cost });
	}

	async function compact() {
		compacting = true;
		try {
			// Pi persists the summary before replying. Model work has no RPC deadline.
			const response = await rpc.send({ type: "compact" }, null);
			if (!response.data?.summary) throw new Error("Pi returned no summary");
			await refreshCost();
			end("paused");
		} catch (error) { fail(error); }
	}

	async function event(e: Record<string, any>) {
		if (e.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(e.method)) {
			rpc.sendUiResponse({ type: "extension_ui_response", id: e.id, cancelled: true });
		}
		opts.onEvent(e);
		if (closed) return;
		if (e.type === "extension_error") {
			const error = `${e.extensionPath}: ${e.error}`;
			if (compacting) return opts.onEvent({ type: "pause_compaction_failed", error });
			throw new Error(error);
		}
		if (pausing === "explicit" && e.type === "message_end" && e.message?.role === "user") {
			if (parseHeader(opts.id, e.message.content)?.kind === "pause") windDownReceived = true;
		}
		if (e.type === "extension_ui_request") {
			if (e.method === "setStatus" && e.statusKey === "autonomous") armed = !!e.statusText;
			if (e.method !== "notify" || !e.message?.startsWith("bakery:")) return;
			const notice = JSON.parse(e.message.slice("bakery:".length));
			switch (notice.type) {
				case "background_tasks": opts.onEvent(notice); break;
				case "ready": ready = true; break;
				case "failure": throw new Error(notice.reason);
				case "waiting": waiting = true; break;
				case "finished": case "suspended":
					if (!prompted) throw new Error(`Unexpected worker outcome: ${notice.type}`);
					terminal = notice.type;
			}
		}
		if (e.type === "message_end" && e.message?.role === "assistant") providerError = e.message.errorMessage;
		if ((e.type === "message_end" && e.message?.usage) || e.type === "compaction_end" || e.type === "agent_settled") {
			await refreshCost();
		}
		if (e.type === "agent_settled" && !closed && !compacting) {
			if (terminal) end(terminal);
			else if (e.aborted) fail("Worker aborted unexpectedly");
			else if (waiting) waiting = false;
			else if (pausing === "explicit") {
				// Disabling reminders can settle the original turn before the pause prompt arrives.
				if (windDownReceived) void compact();
			} else if (pausing) end("paused");
			else fail(providerError || "Worker settled without a Bakery result");
		}
	}

	const rpc = new RpcProcess(invocation, opts.physical, env, event, error => fail(error ?? "Pi exited unexpectedly"));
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
	// A worker waiting on background work may be idle. Plain RPC steer only queues.
	async function steerPrompt(message: string) {
		const response = await rpc.send({ type: "prompt", message, streamingBehavior: "steer" }, timeout);
		if (!["queued", "started"].includes(response.data?.disposition)) throw new Error("Pi did not accept the steering prompt");
	}
	async function start() {
		await assertStoreAvailable(opts.store, opts.id);
		await assertTaskStopped(opts.store, opts.id);
		if (closed) return;
		const file = env.BAKERY_SESSION_FILE = sessionPath();
		const args = ["--mode", "rpc", "--session-dir", sessions, "--session", file,
			"--no-approve", "--no-mcp", "-ne", ...trusted.flatMap(path => ["-e", path])];
		const dir = beginRun(opts.store, opts.id);
		runDir = env.BAKERY_RUN_DIR = dir;
		const state = await rpc.connect(args, {
			detached: true, timeoutMs: timeout,
			beforeExec(pid) {
				recordGroup(pid, "worker", dir);
				registered = true;
			},
		});
		await rpc.flushEvents();
		if (closed) return;
		if (!ready) throw new Error("Bakery companion did not confirm worker readiness");
		if (state?.sessionId !== opts.session || state.sessionFile !== file) {
			throw new Error(`Unexpected Pi session: ${state?.sessionFile}`);
		}
		if (!state.model) throw new Error("Pi has no model configured");
		await refreshCost();
		if (closed) return;
		await assertStoreAvailable(opts.store, opts.id);
		await command("/autonomous");
		if (!armed) throw new Error("Pi failed to enable autonomy");
		if (closed) return;
		await assertStoreAvailable(opts.store, opts.id);
		prompted = true;
		const response = await send("prompt", opts.prompt);
		if (response.data?.disposition !== "started") throw new Error("Pi did not start the task prompt");
		if (!closed) heartbeat = setTimeout(() => check().catch(fail), timeout);
	}
	const started = start().catch(fail);
	let submissions = started;
	const done = result.then(async outcome => {
		if (registered && (outcome instanceof Error || outcome === "interrupted")) {
			await rpc.send({ type: "clear_queue" }, 1_000).catch(() => {});
			await rpc.send({ type: "abort" }, 1_000).catch(() => {});
		}
		await rpc.stop(3_000);
		if (runDir) await finishRun(runDir);
		if (outcome instanceof Error) throw outcome;
		return outcome;
	});
	return {
		done,
		async interrupt() {
			end("interrupted");
			await done;
		},
		async pause(explicit = false) {
			if (closed || terminal || (pausing && (!explicit || pausing === "explicit"))) return;
			const reason = explicit ? "explicit" : "dependency";
			pausing = reason;
			if (!prompted) return end("paused");
			try {
				if (explicit) pauseRun(runDir!);
				await started;
				if (closed || terminal || pausing !== reason) return;
				await command("/pause");
				if (armed) throw new Error("Pi failed to pause autonomy");
				if (closed || terminal || pausing !== reason) return;
				if (!explicit) {
					await send("steer", envelope(opts.id, "steer", "A dependency is blocking this task. Stop work, record progress and end the turn."));
					return;
				}
				await steerPrompt(envelope(opts.id, "pause", windDown()));
			} catch (error) { fail(error); }
		},
		steer(text) {
			// Serialize RPC acceptance, not delivery: concurrent store checks may finish out of order.
			submissions = submissions.then(async () => {
				if (closed || terminal || pausing) return;
				await assertStoreAvailable(opts.store, opts.id);
				if (!closed && !terminal && !pausing) await steerPrompt(text);
			});
			return submissions;
		},
	};
}
