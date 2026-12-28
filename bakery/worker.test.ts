import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { assertNoSurvivors, launch, type Worker } from "./worker.ts";

function run(cwd: string, session: string, onStart?: (worker: Worker) => void) {
	const worker: Worker = launch({
		id: "abcdef", mode: session === "dialog" ? "answer" : "task", repo: cwd, cwd, session, prompt: "/pause",
		onEvent(event) { if (event.type === "agent_start") onStart?.(worker); },
	}, { cli: join(import.meta.dirname, "worker-fixture.ts"), timeoutMs: 1_000 });
	return worker.done;
}

if (process.argv[2] === "crash") {
	await run(process.argv[3], "survivor", () => process.exit(0));
} else {
	const dir = await mkdtemp(join(tmpdir(), "bakery-worker-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	const log = () => readFile(join(dir, "commands"), "utf8");
	try {
		await assert.rejects(run(dir, "missing"), /readiness/);
		assert.doesNotMatch(await log(), /autonomous|Bakery #/);
		assert.equal(await run(dir, "dialog"), "answered");
		assert.doesNotMatch(await log(), /autonomous/);
		assert.equal(await run(dir, "block", worker => void worker.pause()), "paused");
		assert.match(await log(), /\/autonomous\nBakery #abcdef:\n\/pause\n\/pause\nA dependency/);
		assert.doesNotMatch(await log(), /autonomous[\s\S]*abort/);
		assert.equal(await run(dir, "cancel", worker => void worker.interrupt()), "interrupted");
		assert.match(await log(), /clear_queue\nabort\n$/);
		await assert.rejects(run(dir, "settle"), /without a Bakery result/);
		await assert.rejects(run(dir, "exit"), /exited unexpectedly/);
		await assert.rejects(run(dir, "unresponsive"), /Timed out.*get_state/);

		await promisify(execFile)(process.execPath, ["--import", "tsx", import.meta.filename, "crash", dir], {
			cwd: import.meta.dirname, timeout: 15_000,
		});
		const pid = Number(await readFile(join(dir, "bakery/worker.pid"), "utf8"));
		try {
			await assert.rejects(assertNoSurvivors(), /still running/);
		} finally {
			process.kill(pid, "SIGTERM");
		}
		for (let i = 0; i < 100; i++) {
			try { await assertNoSurvivors(); break; }
			catch { await sleep(20); }
		}
		await assertNoSurvivors();
	} finally { await rm(dir, { recursive: true, force: true }); }
}
