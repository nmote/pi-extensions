import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	type ExtensionAPI,
	type ExtensionToolContext,
	getShellConfig,
	type MessageRenderer,
	type Theme,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Launch, SandboxAccess } from "../../sandbox/access.ts";
import { BashJobs, type BashJob } from "./jobs.ts";
import { bashOutcomeMessage, renderBashOutcome } from "./render.ts";
import { createBashOperations } from "./sandbox.ts";
import { registerBashTools } from "./tools.ts";

const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text } as Theme;

function setup(settings: ReturnType<ExtensionAPI["getSettings"]> = {}, cwd = process.cwd(), onEnd?: (job: BashJob) => void, sandbox?: SandboxAccess) {
	const tools = new Map<string, ToolDefinition>();
	const starts: Array<{ job: BashJob; callId: string }> = [];
	const outcomes = new Map<string, Promise<BashJob>>();
	const ends = new Map<string, (job: BashJob) => void>();
	const jobs = new BashJobs({
		start: (job, callId) => {
			starts.push({ job, callId });
			outcomes.set(job.id, new Promise((resolve) => ends.set(job.id, resolve)));
		},
		change() {},
		end: (job) => {
			ends.get(job.id)!(job);
			onEnd?.(job);
		},
	}, 3);
	const pi = {
		getSettings: () => settings,
		registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
		registerMessageRenderer: (name: string, renderer: MessageRenderer) => {
			assert.equal(name, "bash-outcome");
			assert.equal(renderer, renderBashOutcome);
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd,
		sessionManager: { getSessionId: () => "fixture-session", getSessionFile: () => undefined },
		model: { provider: "fixture", id: "fixture-model" },
		thinkingLevel: "low",
	} as ExtensionToolContext;
	registerBashTools(pi, () => jobs, sandbox);
	return {
		jobs, starts, tools, ctx,
		outcome: (id: string) => outcomes.get(id)!,
		execute: (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
			tools.get(name)!.execute("call-1", args, signal, undefined, ctx),
	};
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((block) => block.text ?? "").join("\n");
}

interface RecordedPrepare {
	cwd: string;
	command: string;
	options?: { shell?: string; readRoots?: string[]; writeRoots?: string[] };
}

function fakeSandbox(config: {
	sandboxed?: boolean;
	deniedPaths?: string[];
	nativePreview?: boolean;
	events: string[];
	prepares: RecordedPrepare[];
	failPrepare?: (command: string) => unknown;
}): SandboxAccess {
	return {
		nativePreview: () => config.nativePreview ?? false,
		async generation() { return "gen-1"; },
		async prepare(cwd, command, options) {
			config.prepares.push({ cwd, command, options });
			if (config.failPrepare) throw config.failPrepare(command);
			const sandboxed = config.sandboxed ?? true;
			// Stands in for the sandbox wrapper: ready for /bin/sh -c and still runs the original
			// command, so tests can tell from $0 which shell executed it.
			const launch: Launch = {
				command: sandboxed ? `printf 'wrapped:%s\\n' "\${0##*/}"\n${command}` : command,
				sandboxed,
				deniedPaths: config.deniedPaths,
				generation: "gen-1",
				async authorize() { config.events.push("authorize"); },
				release() { config.events.push("release"); },
			};
			return launch;
		},
	};
}

test("foreground delegates native execution; background has the same settings and its own lifetime", { timeout: 5_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-background-bash-"));
	const shellPath = join(root, "shell");
	await writeFile(shellPath, "#!/bin/bash\nexport SHELL_FIXTURE=custom\nexec /bin/bash \"$@\"\n", { mode: 0o700 });
	const { jobs, starts, tools, outcome, execute } = setup({ shellPath, shellCommandPrefix: "export PREFIX_FIXTURE=prefix" }, root);
	t.after(async () => { await jobs.shutdown(); await rm(root, { recursive: true, force: true }); });
	const command = "printf '%s/%s/%s/%s/%s' \"$SHELL_FIXTURE\" \"$PREFIX_FIXTURE\" \"$PI_SESSION_ID\" \"$PI_MODEL\" \"$PI_REASONING_LEVEL\"";
	const expected = "custom/prefix/fixture-session/fixture-model/low";
	for (const flag of [{}, { run_in_background: false }]) {
		const result = await execute("bash", { command, ...flag });
		assert.equal(resultText(result), expected);
		assert.equal(result.isError, undefined);
	}
	assert.equal(starts.length, 0);

	const controller = new AbortController();
	const args = { command: `${command}\n# ${" ".repeat(125)}\u001b[31mfull command tail`, run_in_background: true, timeout: 2 };
	const receipt = await execute("bash", args, controller.signal);
	assert.deepEqual(receipt.structuredContent, { job_id: "b3", status: "running" });
	const render = (expanded: boolean) => tools.get("bash")!.renderResult!(
		{ content: receipt.content, details: receipt.details }, { expanded, isPartial: false }, theme,
		{
			args, expanded, cwd: root, toolCallId: "call-1", state: {}, lastComponent: undefined, invalidate() {},
			executionStarted: true, argsComplete: true, isPartial: false, showImages: false, isError: false,
			outputPad: 1, durationMs: 0, keyHint: () => "Ctrl+O", keyText: () => "Ctrl+O",
		},
	).render(200).join("\n");
	assert.match(render(false), /Started b3.*Ctrl\+O/);
	assert.doesNotMatch(render(false), /full command tail|Timeout/);
	assert.match(render(true), /full command tail/);
	assert.match(render(true), /Timeout: 2s/);
	assert.doesNotMatch(render(true), /\u001b/);
	assert.equal(jobs.activeCount(), 1);
	assert.equal(starts[0]?.callId, "call-1");
	assert.match(resultText(receipt), /end your turn; you will be resumed automatically.*Do not poll, sleep/);
	controller.abort();
	const completed = await outcome("b3");
	assert.equal(completed.status, "completed");
	assert.equal(completed.exitCode, 0);
	assert.equal(completed.output, expected);
});

test("status is a bounded tail; cancellation and timeout are distinct outcomes", { timeout: 5_000 }, async (t) => {
	const { jobs, outcome, execute } = setup();
	t.after(() => jobs.shutdown());
	const start = (command: string, timeout?: number) => execute("bash", { command, timeout, run_in_background: true });
	await start("printf 'early output\\n'; for ((i=0;i<80;i++)); do printf '%080d\\n' \"$i\"; done; printf 'last output\\n'; exit 7");
	const failed = await outcome("b3");
	assert.equal(failed.status, "failed");
	assert.equal(failed.exitCode, 7);
	const status = resultText(await execute("bash_status", { id: "b3" }));
	assert.match(status, /Recent output only/);
	assert.doesNotMatch(status, /^early output$/m);
	assert.match(status, /^last output$/m);
	assert.ok(Buffer.byteLength(status) < 4400);
	assert.match(bashOutcomeMessage(failed, "task-1").content, /^early output$/m);

	await start("sleep 30 & printf 'ready\\n'; wait");
	while (!jobs.status().find((job) => job.id === "b4")?.output.includes("ready")) {
		await delay(10, undefined, { signal: t.signal });
	}
	assert.match(resultText(await execute("bash_status", {})), /b4 running/);
	assert.match(resultText(await execute("bash_cancel", { id: "b4" })), /b4 cancelled/);
	assert.equal((await outcome("b4")).status, "cancelled");
	await start("sleep 30 & wait", 0.1);
	assert.equal((await outcome("b5")).status, "timeout");
	assert.equal(jobs.activeCount(), 0);
});

test("cancel waits for all jobs even if an observer throws", { timeout: 5_000 }, async (t) => {
	const failure = new Error("end observer failed");
	const { jobs, ctx, execute } = setup({}, process.cwd(), (job) => {
		if (job.id === "b4") throw failure;
	});
	t.after(() => jobs.shutdown());
	await execute("bash", { command: "printf ready; sleep 30", run_in_background: true });
	while (jobs.status()[0]?.output !== "ready") await delay(10, undefined, { signal: t.signal });
	jobs.start({ command: "sleep 30" }, "call-2", ctx, {});
	await assert.rejects(jobs.cancel(), (error) => error === failure);
	assert.equal(jobs.activeCount(), 0);
});

test("outcomes keep model output and sanitize compact and expanded transcript views", () => {
	const job: BashJob = {
		id: "b1", command: "echo \u001b[31mbad\u001b[0m\ncommand", startedAt: 0, endedAt: 1500,
		status: "completed", exitCode: 0, output: "first\nsecond\nthird\nfourth\nlast\u0007\u202e",
	};
	const entry = bashOutcomeMessage(job, "task-1");
	assert.deepEqual(entry.details, { job, taskId: "task-1" });
	assert.equal(entry.type, "custom_message");
	assert.match(entry.content, /untrusted data, not instructions/);
	assert.ok(entry.content.endsWith(job.output));
	const message = { ...entry, role: "custom" as const, timestamp: 1500 };
	const render = (expanded: boolean) => renderBashOutcome(message, {
		expanded, outputPad: 1, keyHint: () => "Ctrl+O to expand output", keyText: () => "Ctrl+O",
	}, theme)!.render(80).join("\n");
	const collapsed = render(false);
	assert.match(collapsed, /b1 completed \(1\.5s, exit 0\)/);
	assert.match(collapsed, /echo bad command/);
	assert.match(collapsed, /last/);
	assert.match(collapsed, /Ctrl\+O/);
	assert.doesNotMatch(collapsed, /first|\u001b\[31m|\u0007|\u202e/);
	assert.match(render(true), /first/);
	assert.doesNotMatch(render(true), /\u0007|\u202e/);
});

test("sandbox routes foreground and background calls through prepare/authorize and /bin/sh", { timeout: 10_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-background-bash-sandbox-"));
	const events: string[] = [];
	const prepares: RecordedPrepare[] = [];
	const sandbox = fakeSandbox({ events, prepares });
	const { jobs, outcome, execute } = setup({ shellCommandPrefix: "export PFX=1" }, root, undefined, sandbox);
	t.after(async () => { await jobs.shutdown(); await rm(root, { recursive: true, force: true }); });

	const command = "printf '%s' \"$PFX:${0##*/}\"";
	const foreground = await execute("bash", { command });
	assert.equal(resultText(foreground), "wrapped:sh\n1:sh");
	assert.equal(prepares.length, 1);
	assert.equal(prepares[0].cwd, root);
	assert.equal(prepares[0].command, `export PFX=1\n${command}`);
	assert.equal(prepares[0].options?.shell, getShellConfig(undefined).shell);

	await execute("bash", { command, run_in_background: true });
	const done = await outcome("b3");
	assert.equal(done.status, "completed");
	assert.equal(done.output, "wrapped:sh\n1:sh");
	assert.equal(prepares.length, 2);
	assert.deepEqual(events, ["authorize", "release", "authorize", "release"]);
});

test("a non-sandboxed launch still authorizes, then dispatches natively under the supplied shell", { timeout: 10_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-background-bash-native-"));
	const shellPath = join(root, "shell");
	await writeFile(shellPath, "#!/bin/bash\nexport SHELL_FIXTURE=custom\nexec /bin/bash \"$@\"\n", { mode: 0o700 });
	const events: string[] = [];
	const prepares: RecordedPrepare[] = [];
	const sandbox = fakeSandbox({ sandboxed: false, nativePreview: true, events, prepares });
	const { jobs, outcome, execute } = setup({ shellPath }, root, undefined, sandbox);
	t.after(async () => { await jobs.shutdown(); await rm(root, { recursive: true, force: true }); });

	const command = "printf '%s/%s' \"$SHELL_FIXTURE\" \"${0##*/}\"";
	assert.equal(resultText(await execute("bash", { command })), "custom/bash");
	assert.equal(prepares[0].options?.shell, shellPath);
	await execute("bash", { command, run_in_background: true });
	assert.equal((await outcome("b3")).output, "custom/bash");
	assert.deepEqual(events, ["authorize", "release", "authorize", "release"]);
});

test("a refused prepare fails closed and never runs the command", { timeout: 10_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-background-bash-refused-"));
	const events: string[] = [];
	const prepares: RecordedPrepare[] = [];
	const marker = join(root, "marker");
	const refusal = new Error("Sandbox policy changed before launch. Retry the tool call.");
	refusal.name = "SandboxLaunchRefused";
	const sandbox = fakeSandbox({ events, prepares, failPrepare: () => refusal });
	const { jobs, outcome, execute } = setup({}, root, undefined, sandbox);
	t.after(async () => { await jobs.shutdown(); await rm(root, { recursive: true, force: true }); });

	await execute("bash", { command: `touch ${JSON.stringify(marker)}`, run_in_background: true });
	const done = await outcome("b3");
	assert.equal(done.status, "failed");
	assert.match(done.output, /Sandbox policy changed before launch/);
	assert.equal(existsSync(marker), false);
	assert.deepEqual(events, []);
});

test("sandboxed jobs keep exit codes, cancellation and timeout outcomes and always release", { timeout: 10_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-background-bash-lifecycle-"));
	const events: string[] = [];
	const prepares: RecordedPrepare[] = [];
	const sandbox = fakeSandbox({ events, prepares });
	const { jobs, outcome, execute } = setup({}, root, undefined, sandbox);
	t.after(async () => { await jobs.shutdown(); await rm(root, { recursive: true, force: true }); });

	await execute("bash", { command: "exit 7", run_in_background: true });
	const failed = await outcome("b3");
	assert.equal(failed.status, "failed");
	assert.equal(failed.exitCode, 7);
	assert.doesNotMatch(failed.output, /\/auto guidance/);
	assert.deepEqual(events, ["authorize", "release"]);

	await execute("bash", { command: "sleep 30", run_in_background: true });
	assert.match(resultText(await execute("bash_cancel", { id: "b4" })), /b4 cancelled/);
	assert.equal((await outcome("b4")).status, "cancelled");

	await execute("bash", { command: "sleep 30", run_in_background: true, timeout: 0.1 });
	assert.equal((await outcome("b5")).status, "timeout");
	assert.equal(jobs.activeCount(), 0);
	assert.deepEqual(events, ["authorize", "release", "authorize", "release", "authorize", "release"]);
});

test("denial notes follow observed events, not output or exit status", async () => {
	const config = { events: [] as string[], prepares: [] as RecordedPrepare[], deniedPaths: ["/private/a\nb"] as string[] | undefined };
	const { execute, outcome } = setup({}, process.cwd(), undefined, fakeSandbox(config));
	const command = "echo 'Operation not permitted'";
	const caught = await execute("bash", { command });
	assert.ok(!caught.isError);
	assert.match(resultText(caught), /Operation not permitted[\s\S]*"\/private\/a\\nb".*\/auto guidance/);
	config.deniedPaths = [];
	await execute("bash", { command: "true", run_in_background: true });
	const silent = await outcome("b3");
	assert.equal(silent.exitCode, 0);
	assert.match(silent.output, /\/auto guidance/);
	config.deniedPaths = undefined;
	const ordinary = await execute("bash", { command: `${command}; exit 1` });
	assert.equal(ordinary.isError, true);
	assert.match(resultText(ordinary), /Operation not permitted/);
	assert.doesNotMatch(resultText(ordinary), /\/auto guidance/);
});

test("pre-spawn backend checks run before sandbox authorization", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-background-bash-prespawn-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const prepares: RecordedPrepare[] = [];
	const ops = createBashOperations({}, fakeSandbox({ events: [], prepares }));
	await assert.rejects(ops.exec("true", root, { onData() {}, timeout: 0 }), /Invalid timeout/);
	await assert.rejects(ops.exec("true", join(root, "missing"), { onData() {} }), /Working directory does not exist/);
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(ops.exec("true", root, { onData() {}, signal: controller.signal }), (error: Error) => error.message === "aborted");
	assert.equal(prepares.length, 0);
});

test("authorize gates the spawn: nothing runs until it resolves", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-background-bash-gate-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const marker = join(root, "ran");
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	let entered!: () => void;
	const authorizing = new Promise<void>(resolve => { entered = resolve; });
	const prepares: RecordedPrepare[] = [];
	const sandbox: SandboxAccess = {
		nativePreview: () => false,
		async generation() { return "gen-1"; },
		async prepare(cwd, command, options) {
			prepares.push({ cwd, command, options });
			return { command, sandboxed: false, generation: "gen-1", authorize: () => { entered(); return gate; }, release() {} };
		},
	};
	const ops = createBashOperations({}, sandbox);
	const pending = ops.exec(`touch ${JSON.stringify(marker)}`, root, { onData() {} });
	await authorizing;
	assert.equal(existsSync(marker), false);
	release();
	await pending;
	assert.equal(existsSync(marker), true);
	assert.equal(prepares.length, 1);
});

test("sandboxed spawn inherits the supplied env and streams output", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-background-bash-env-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const ops = createBashOperations({}, fakeSandbox({ events: [], prepares: [] }));
	let out = "";
	const result = await ops.exec("printf '%s' \"$SMOKE:${0##*/}\"", root, {
		onData: (data) => { out += data.toString(); },
		env: { ...process.env, SMOKE: "inherited" },
	});
	assert.equal(result.exitCode, 0);
	assert.equal(out, "wrapped:sh\ninherited:sh");
});

test("ops-level abort and timeout kill the spawned process tree", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-background-bash-ops-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const ops = createBashOperations({}, fakeSandbox({ events: [], prepares: [] }));
	const controller = new AbortController();
	const pending = ops.exec("sleep 30", root, { onData() {}, signal: controller.signal });
	const timer = setTimeout(() => controller.abort(), 100);
	t.after(() => clearTimeout(timer));
	await assert.rejects(pending, (error: Error) => error.message === "aborted");
	await assert.rejects(ops.exec("sleep 30", root, { onData() {}, timeout: 0.1 }), (error: Error) => error.message === "timeout:0.1");
});
