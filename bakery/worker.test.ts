import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { createBashOperations } from "../exts/background-tasks/bash/sandbox.ts";
import { BacklogStore } from "../exts/backlog/store.ts";
import { envelope } from "./protocol.ts";
import { injectBlocked } from "./fixtures/blocked.ts";
import { acquireScheduler, assertTaskStopped, launch, type Worker } from "./worker.ts";

const backlog = (cwd: string) => new BacklogStore(join(cwd, "backlog"));

const warnings: string[] = [];
function run(cwd: string, session: string, onStart?: (worker: Worker) => void, observe?: (event: Record<string, any>) => void) {
	const id = session === "dialog" ? "bbbbbb" : "abcdef";
	const worker: Worker = launch({
		store: backlog(cwd), id, repo: cwd, cwd, session, prompt: envelope(id, "assignment", "/pause"),
		delivery: "branch", target: "main", physical: cwd, managed: { token: "fixture" },
		onEvent(event) {
			if (event.type === "pause_compaction_failed") warnings.push(event.error);
			if (session === "startup" && event.method === "notify") void worker.pause(true);
			if (event.type === "agent_start") onStart?.(worker);
			observe?.(event);
		},
	}, { cli: join(import.meta.dirname, "worker-fixture.ts"), timeoutMs: session === "bash-crash" ? 12_000 : 1_000 });
	return worker.done;
}

if (process.argv[2] === "bash-crash") {
	const cwd = process.argv[3];
	const ops = createBashOperations({}, {
		nativePreview: () => true,
		async generation() { return "test"; },
		async prepare(_, command) {
			return { command, sandboxed: false, generation: "test", async authorize() {}, release() {} };
		},
	});
	await ops.exec("true", cwd, { onData() {} });
	assert.deepEqual(await readdir(process.env.BAKERY_RUN_DIR!), ["worker.pid"]);
	await ops.exec('echo $$ > shell.pid; echo ready; exec sleep 15', cwd, {
		onData() { process.kill(process.pid, "SIGKILL"); },
	});
} else if (process.argv[2] === "crash") {
	await acquireScheduler(backlog(process.argv[3]));
	await run(process.argv[3], "survivor", () => process.exit(0));
} else {
	const dir = await realpath(await mkdtemp(join(tmpdir(), "bakery-worker-")));
	process.env.PI_CODING_AGENT_DIR = dir;
	const log = () => readFile(join(dir, "commands"), "utf8");
	const store = backlog(dir);
	const runs = join(store.dir, ".bakery/runs");
	try {
		const legacy = join(dir, "bakery", "bash-1.pid");
		await mkdir(join(dir, "bakery"));
		await writeFile(legacy, "1");
		await assert.rejects(acquireScheduler(store), /Invalid process group/);
		await unlink(legacy);
		const release = await acquireScheduler(store);
		await assert.rejects(acquireScheduler(backlog(dir)), /scheduler .*may still be running/);
		await assert.rejects(run(dir, "missing"), /readiness/);
		await assert.rejects(run(dir, "wrong-file"), /Unexpected Pi session/);
		assert.equal(await run(dir, "startup"), "paused");
		assert.doesNotMatch(await log(), /autonomous|Bakery #/);
		assert.equal(await run(dir, "dialog"), "finished");
		assert.match(await log(), /\/autonomous\n\[Bakery #bbbbbb assignment\]/);
		assert.equal(await run(dir, "block", worker => void worker.pause()), "paused");
		assert.match(await log(), /\/autonomous\n\[Bakery #abcdef assignment\]\n\/pause\n\/pause\n\[Bakery #abcdef steer\]/);
		assert.doesNotMatch(await log(), /compact/);
		assert.equal(await run(dir, "pause-task", worker => void worker.pause(true)), "paused");
		assert.match(await log(), /\/pause\n\[Bakery #abcdef pause\]/);
		assert.equal(await run(dir, "pause-idle", worker => void worker.pause(true)), "paused");
		assert.match(await log(), /\/pause\nget_session_stats\n\[Bakery #abcdef pause\]/);
		assert.deepEqual(warnings, ["Error: No compaction model"]);
		assert.doesNotMatch(await log(), /autonomous[\s\S]*abort/);
		assert.equal(await run(dir, "cancel", worker => void worker.interrupt()), "interrupted");
		assert.match(await log(), /clear_queue\nabort\n$/);
		assert.equal((await log()).match(/settling\nget_session_stats\ncompact\n/g)?.length, 2);
		{
			const before = await log();
			const restore = injectBlocked(new Map([["bbbbbb", "synthetic conflict"]]));
			try { await assert.rejects(run(dir, "dialog"), /synthetic conflict/); }
			finally { restore(); }
			assert.equal(await log(), before, "conflicted startup does not spawn Pi");
		}
		{
			const before = await log();
			let restore: (() => void) | undefined;
			try {
				await assert.rejects(run(dir, "dialog", undefined, event => {
					if (event.method === "notify" && event.message === 'bakery:{"type":"ready"}') {
						restore ??= injectBlocked(new Map([["bbbbbb", "synthetic conflict"]]));
					}
				}), /synthetic conflict/);
			} finally { restore?.(); }
			assert.doesNotMatch((await log()).slice(before.length), /\/autonomous|Bakery #/);
		}
		{
			const before = await log();
			let restore: (() => void) | undefined;
			try {
				await assert.rejects(run(dir, "dialog", undefined, event => {
					if (event.method === "setStatus" && event.statusKey === "autonomous" && event.statusText) {
						restore ??= injectBlocked(new Map([["bbbbbb", "synthetic conflict"]]));
					}
				}), /synthetic conflict/);
			} finally { restore?.(); }
			const commands = (await log()).slice(before.length);
			assert.match(commands, /\/autonomous/);
			assert.doesNotMatch(commands, /Bakery #bbbbbb/);
		}
		{
			let restore: (() => void) | undefined;
			let running: Worker | undefined;
			let steering: Promise<void> | undefined;
			let started!: () => void;
			const agentStarted = new Promise<void>(resolve => { started = resolve; });
			const done = run(dir, "hold", worker => {
				running = worker;
				restore = injectBlocked(new Map([["abcdef", "synthetic conflict"]]));
				steering = worker.steer("blocked update");
				started();
			});
			const outcome = done.catch(error => error);
			try {
				await agentStarted;
				await assert.rejects(steering!, /synthetic conflict/);
				assert.doesNotMatch(await log(), /blocked update/);
			} finally {
				restore?.();
				await running?.interrupt();
			}
			assert.equal(await outcome, "interrupted");
		}
		await assert.rejects(run(dir, "settle"), /without a Bakery result/);
		await assert.rejects(run(dir, "exit"), /exited unexpectedly/);
		await assert.rejects(run(dir, "unresponsive"), /Timed out.*get_state/);

		await assert.rejects(run(dir, "bash-crash"), /Bash group still running/);
		const shell = Number(await readFile(join(dir, "shell.pid"), "utf8"));
		try {
			await assert.rejects(assertTaskStopped(store, "abcdef"), new RegExp(`bash-${shell}`));
			assert.equal(await run(dir, "dialog"), "finished");
			await release();
			await assert.rejects(acquireScheduler(store), /Bash group still running/);
		} finally {
			process.kill(shell, "SIGTERM");
		}
		await (await acquireScheduler(store))();
		await promisify(execFile)(process.execPath, ["--import", "tsx", import.meta.filename, "crash", dir], {
			cwd: import.meta.dirname, timeout: 15_000,
		});
		const pid = Number(await readFile(join(runs, (await readdir(runs))[0], "worker.pid"), "utf8"));
		try {
			await assert.rejects(acquireScheduler(store), /worker group .*still running/);
		} finally {
			process.kill(pid, "SIGTERM");
		}
		for (let i = 0; i < 100; i++) {
			try { await assertTaskStopped(store, "abcdef"); break; }
			catch { await sleep(20); }
		}
		await (await acquireScheduler(store))();
		assert.deepEqual(await readdir(runs), []);
	} finally { await rm(dir, { recursive: true, force: true }); }
}
