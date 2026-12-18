import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SandboxRuntime } from "./runtime.ts";

const filesystem = { allowWrite: [{ path: "/project/[literal]", literal: true }], denyRead: [], denyWrite: [] };
const runtimeModule = new URL("./fixtures/runtime-double.mjs", import.meta.url);
type Event = { type: string; pid: number; [key: string]: unknown };

test("denial reports are deduplicated and capped per launch", async () => {
	const { recordDenial } = await import(new URL("./denials.mjs", import.meta.url).href);
	const launches = new Map([["AAA", { id: 1 }], ["BBB", { id: 2 }]]);
	const report = (path: string, tag = "AAA") => recordDenial(launches,
		`Sandbox: bash(123) deny(1) file-read-metadata ${path}\nCMD64_${tag}_END_test_SBX`);
	assert.deepEqual(report("<private>"), { type: "denied", id: 1 });
	assert.equal(report("<private>"), undefined);
	for (let i = 0; i < 10; i++) {
		const path = `/home/a file ${i}`;
		assert.deepEqual(report(path), { type: "denied", id: 1, path });
		assert.equal(report(path), undefined);
	}
	assert.equal(report("/other"), undefined);
	assert.deepEqual(report("/home/a file 0", "BBB"), { type: "denied", id: 2, path: "/home/a file 0" });
});

function events(cwd: string): Event[] {
	try {
		return readFileSync(join(cwd, "events"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return [];
	}
}

async function event(cwd: string, type: string): Promise<Event> {
	const until = Date.now() + 5_000;
	while (Date.now() < until) {
		const found = events(cwd).find((e) => e.type === type);
		if (found) return found;
		await delay(10);
	}
	throw new Error(`No ${type} event: ${JSON.stringify(events(cwd))}`);
}

function setup(t: TestContext) {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-sandbox-runtime-")));
	const cwd = join(root, "cwd");
	mkdirSync(cwd);
	const runtime = new SandboxRuntime({ runtimeModule });
	t.after(() => {
		runtime.close();
		rmSync(root, { recursive: true, force: true });
	});
	return { root, cwd, runtime };
}

test("Linux refuses startup and wrapping before launching SRT", async () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	const runtime = new SandboxRuntime();
	try {
		Object.defineProperty(process, "platform", { value: "linux" });
		await assert.rejects(runtime.start(process.cwd()), /only available on macOS/);
		await assert.rejects(runtime.wrap(process.cwd(), filesystem, "true"), /refusing to run unsandboxed/);
	} finally {
		Object.defineProperty(process, "platform", platform);
		runtime.close();
	}
});

test("one lazy manager per canonical cwd; close drains wrappers before reset", async (t) => {
	const { root, cwd, runtime } = setup(t);
	const alias = join(root, "alias");
	symlinkSync(cwd, alias);
	assert.deepEqual(events(cwd), []);
	const hold = join(cwd, "hold-initialize");
	writeFileSync(hold, "");
	const started = runtime.start(cwd);
	const command = "printf '%s\\n' 'literal!'\ntrue";
	const pending = runtime.wrap(alias, filesystem, command, "/bin/sh");
	const init = await event(cwd, "initialize");
	assert.equal(init.cwd, cwd);
	assert.deepEqual(init.network, { deniedDomains: [], allowAllUnixSockets: true });
	assert.equal(init.enableWeakerNetworkIsolation, true);
	assert.deepEqual(events(cwd).map((item) => item.type), ["initialize"]);
	unlinkSync(hold);
	const [first] = await Promise.all([pending, started]);
	const second = await runtime.wrap(cwd, { ...filesystem, allowWrite: [] }, "other-command");
	t.after(() => { first.release(); second.release(); });
	const wrappers = events(cwd).filter((item) => item.type === "wrap");
	assert.deepEqual(wrappers.map((item) => item.pid), [init.pid, init.pid]);
	assert.deepEqual(wrappers[0], { type: "wrap", pid: init.pid, command, shell: "/bin/sh", filesystem });
	assert.deepEqual(wrappers[1].filesystem, { ...filesystem, allowWrite: [] });
	assert.equal(first.command, process.platform === "darwin" ? "GIT_TEMPLATE_DIR= exec /usr/bin/env /bin/true" : "GIT_TEMPLATE_DIR= exec env /bin/true");

	const holdWrap = join(cwd, "hold-wrap");
	writeFileSync(holdWrap, "");
	const inFlight = runtime.wrap(cwd, filesystem, "hold-wrap");
	await event(cwd, "holding-wrap");
	runtime.close();
	await assert.rejects(runtime.wrap(cwd, filesystem, "too-late"), /runtime is closed/);
	unlinkSync(holdWrap);
	await assert.rejects(inFlight, /runtime is closed/);
	first.release();
	first.release();
	second.release();
	assert.deepEqual(await event(cwd, "reset"), { type: "reset", pid: init.pid, outstanding: 0 });
	assert.deepEqual(events(cwd).filter((item) => item.type === "release").map((item) => item.outstanding), [2, 1, 0]);
});

test("another cwd gets its own manager; its direct SIGTERM cannot reset a live lease", async (t) => {
	const { root, cwd, runtime } = setup(t);
	await runtime.start(cwd);
	const other = join(root, "other");
	mkdirSync(other);
	const wrapped = await runtime.wrap(other, filesystem, "held");
	t.after(wrapped.release);
	const first = await event(cwd, "initialize");
	const second = await event(other, "initialize");
	assert.notEqual(first.pid, second.pid);
	assert.equal(second.cwd, other);
	process.kill(second.pid, "SIGTERM");
	const until = Date.now() + 5_000;
	while (true) {
		try { (await runtime.wrap(other, filesystem, "after-signal")).release(); }
		catch (error) { assert.match(String(error), /received SIGTERM/); break; }
		assert.ok(Date.now() < until, "manager did not handle SIGTERM");
		await delay(10);
	}
	assert.ok(!events(other).some((entry) => entry.type === "reset" || entry.type === "premature-signal-cleanup"));
	wrapped.release();
	await event(other, "reset");
	runtime.close();
	await event(cwd, "reset");
});

test("initialization, failed wraps and an unexpected manager exit never return a native command", async (t) => {
	const { root, cwd, runtime } = setup(t);
	const failure = join(root, "failed-cwd");
	mkdirSync(failure);
	writeFileSync(join(failure, "fail-initialize"), "");
	await assert.rejects(runtime.start(failure), /Fixture init failed/);
	await assert.rejects(runtime.wrap(failure, filesystem, "never"), /Fixture init failed/);
	await event(failure, "reset");
	assert.deepEqual(events(failure).map((item) => item.type), ["initialize", "reset"]);
	await assert.rejects(runtime.wrap(cwd, { ...filesystem, disabled: true }, "never"), /cannot be disabled/);
	await assert.rejects(runtime.wrap(cwd, filesystem, "raw-wrapper"), /did not supply an enforced wrapper/);
	await assert.rejects(runtime.wrap(cwd, filesystem, "fail-wrap"), /Fixture wrap failed/);
	await assert.rejects(runtime.wrap(cwd, filesystem, "lose-manager"), /connection lost|exited/);
	await assert.rejects(runtime.start(cwd), /connection lost|exited/);
	assert.deepEqual(events(cwd).map((item) => item.type), ["initialize", "wrap", "wrap", "wrap"]);
});

test("a hung startup rejects and can still shut down", async (t) => {
	const { cwd } = setup(t);
	const hold = join(cwd, "hold-initialize");
	writeFileSync(hold, "");
	const runtime = new SandboxRuntime({ runtimeModule, startupTimeoutMs: 1_000 });
	t.after(() => runtime.close());
	await assert.rejects(runtime.start(cwd), /startup timed out/);
	await assert.rejects(runtime.wrap(cwd, filesystem, "never"), /startup timed out/);
	unlinkSync(hold);
	await event(cwd, "reset");
});
