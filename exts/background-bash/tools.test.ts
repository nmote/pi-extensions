import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	type ExtensionAPI,
	type ExtensionToolContext,
	type MessageRenderer,
	type Theme,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { BashJobs, type BashJob } from "./jobs.ts";
import { bashOutcomeMessage, renderBashOutcome } from "./render.ts";
import { registerBashTools } from "./tools.ts";

const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text } as Theme;

function setup(settings: ReturnType<ExtensionAPI["getSettings"]> = {}, cwd = process.cwd(), onEnd?: (job: BashJob) => void) {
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
	registerBashTools(pi, () => jobs);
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
