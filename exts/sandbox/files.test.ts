import assert from "node:assert/strict";
import { access, chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	type ExtensionAPI,
	type ExtensionToolContext,
	type Theme,
	type ToolDefinition,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import type { Launch, SandboxAccess } from "./access.ts";
import { registerEditRenderer, registerFileTools } from "./files.ts";

type RecordedCall = { cwd: string; command: string; options: unknown; events: string[] };

type Resolver = (toolName: string, next: () => unknown) => unknown;

function stubPi(options: { settings?: () => unknown } = {}) {
	const tools = new Map<string, ToolDefinition>();
	const renderers: Resolver[] = [];
	let settingsCalls = 0;
	const pi = {
		registerTool: (tool: ToolDefinition) => void tools.set(tool.name, tool),
		registerToolRenderer: (resolver: Resolver) => void renderers.push(resolver),
		getSettings: () => {
			settingsCalls++;
			if (options.settings) return options.settings();
			return {};
		},
	} as unknown as ExtensionAPI;
	return { pi, tools, renderers, settingsCalls: () => settingsCalls };
}

function stubSandbox(options: {
	sandboxed: boolean;
	nativePreview?: boolean;
	wrap?: (command: string) => string;
	failPrepare?: unknown;
	failAuthorize?: unknown;
}) {
	const calls: RecordedCall[] = [];
	const sandbox: SandboxAccess = {
		nativePreview: () => options.nativePreview ?? !options.sandboxed,
		generation: async () => "stub-generation",
		prepare: async (cwd, command, opts) => {
			const call: RecordedCall = { cwd, command, options: opts, events: ["prepare"] };
			calls.push(call);
			if (options.failPrepare) throw options.failPrepare;
			const launch: Launch = {
				command: options.wrap ? options.wrap(command) : command,
				sandboxed: options.sandboxed,
				generation: "stub-generation",
				authorize: async () => {
					call.events.push("authorize");
					if (options.failAuthorize) throw options.failAuthorize;
				},
				release: () => {
					call.events.push("release");
				},
			};
			return launch;
		},
	};
	return { sandbox, calls };
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "pi-sandbox-files-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const ctxFor = (cwd: string) => ({ cwd, model: { id: "fixture-model", input: ["text"] } }) as unknown as ExtensionToolContext;

function execute(tools: Map<string, ToolDefinition>, name: string, args: Record<string, unknown>, cwd: string) {
	return tools.get(name)!.execute("call-1", args, undefined, undefined, ctxFor(cwd));
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((block) => block.text ?? "").join("\n");
}

function launchOptions(call: RecordedCall): { shell?: string; readRoots?: string[] } {
	return call.options as { shell?: string; readRoots?: string[] };
}

test("registers all six overrides with defaultActive false and defers getSettings", () => {
	const { pi, tools, settingsCalls } = stubPi({ settings: () => { throw new Error("settings read during registration"); } });
	const { sandbox } = stubSandbox({ sandboxed: true });
	registerFileTools(pi, sandbox);
	for (const name of ["read", "write", "edit", "ls", "find", "grep"]) {
		assert.ok(tools.has(name), `missing override for ${name}`);
		assert.equal(tools.get(name)!.defaultActive, false, `${name} must not force-activate`);
	}
	assert.equal(settingsCalls(), 0, "getSettings must not run in the factory");
});

test("disabled: native dispatch after authorize, release in finally, settings read at execution", async () => {
	await withTempDir(async (dir) => {
		const target = join(dir, "native.txt");
		const { pi, tools, renderers, settingsCalls } = stubPi();
		const { sandbox, calls } = stubSandbox({ sandboxed: false });
		registerFileTools(pi, sandbox);
		const result = await execute(tools, "write", { path: target, content: "hello native" }, dir);
		assert.match(resultText(result), /Successfully wrote/);
		assert.equal(await readFile(target, "utf8"), "hello native");
		assert.deepEqual(calls[0].events, ["prepare", "authorize", "release"]);
		assert.ok(settingsCalls() >= 1, "getSettings runs at execution time");
		registerEditRenderer(pi, sandbox);
		const marker = { renderCall: () => "native" };
		assert.equal(renderers[0]("edit", () => marker), marker, "native preview delegates to built-in renderers");
	});
});

test("native execute is not gated by nativePreview; only authorize decides", async () => {
	await withTempDir(async (dir) => {
		const target = join(dir, "native2.txt");
		const { pi, tools } = stubPi();
		const { sandbox } = stubSandbox({ sandboxed: false, nativePreview: false });
		registerFileTools(pi, sandbox);
		const result = await execute(tools, "write", { path: target, content: "x" }, dir);
		assert.match(resultText(result), /Successfully wrote/);
		assert.equal(await readFile(target, "utf8"), "x");
	});
});

test("sandboxed: helper runs through /bin/sh -c launch.command; args stay on stdin", async () => {
	await withTempDir(async (dir) => {
		const probe = `sandbox-probe-${process.pid}.txt`;
		const target = join(dir, probe);
		await writeFile(target, "sandboxed contents\n");
		const { pi, tools } = stubPi();
		const { sandbox, calls } = stubSandbox({ sandboxed: true });
		registerFileTools(pi, sandbox);
		const result = await execute(tools, "read", { path: target }, dir);
		assert.match(resultText(result), /sandboxed contents/);
		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0].events, ["prepare", "authorize", "release"]);
		const options = launchOptions(calls[0]);
		assert.equal(options.shell, "/bin/sh");
		assert.ok(options.readRoots?.includes(process.execPath), "interpreter is a launch read root");
		assert.ok(options.readRoots?.some((root) => root.endsWith("file-helper.mjs")), "helper is a launch read root");
		assert.ok(!calls[0].command.includes(probe), "tool arguments must not appear in the command string");
		assert.ok(!calls[0].command.includes(dir), "cwd must not appear in the command string");
		assert.match(calls[0].command, /^'.*' '.*file-helper\.mjs'$/);
	});
});

test("sandboxed: tool arguments are never shell-evaluated", async () => {
	await withTempDir(async (dir) => {
		const pwned = join(dir, "pwned");
		const { pi, tools } = stubPi();
		const { sandbox } = stubSandbox({ sandboxed: true });
		registerFileTools(pi, sandbox);
		await assert.rejects(execute(tools, "read", { path: `x'; touch ${pwned}; '` }, dir));
		await assert.rejects(access(pwned), "shell metacharacters in tool args must not be evaluated");
	});
});

test("sandboxed: ordinary permission errors and ENOENT do not imply a sandbox denial", async () => {
	await withTempDir(async (dir) => {
		const secret = join(dir, "secret.txt");
		await writeFile(secret, "classified\n");
		await chmod(secret, 0o000);
		const { pi, tools } = stubPi();
		const { sandbox } = stubSandbox({ sandboxed: true });
		registerFileTools(pi, sandbox);
		if (process.getuid?.() !== 0) {
			await assert.rejects(execute(tools, "read", { path: secret }, dir), (error: Error) => {
				assert.doesNotMatch(error.message, /guidance/);
				return /EACCES|permission denied/i.test(error.message);
			});
		}
		await assert.rejects(execute(tools, "read", { path: join(dir, "missing.txt") }, dir), (error: Error) => {
			assert.ok(!/guidance/.test(error.message), "plain missing files must not be labelled as denials");
			return /ENOENT|no such file/i.test(error.message);
		});
	});
});

test("fail closed when prepare fails or authorize denies", async () => {
	await withTempDir(async (dir) => {
		const target = join(dir, "nope.txt");
		const prepared = stubPi();
		const failingPrepare = stubSandbox({ sandboxed: true, failPrepare: new Error("manager down") });
		registerFileTools(prepared.pi, failingPrepare.sandbox);
		await assert.rejects(execute(prepared.tools, "write", { path: target, content: "x" }, dir), /refusing write call: manager down/);
		assert.deepEqual(failingPrepare.calls[0].events, ["prepare"]);

		const denied = stubPi();
		const failingAuthorize = stubSandbox({ sandboxed: true, failAuthorize: new Error("policy changed") });
		registerFileTools(denied.pi, failingAuthorize.sandbox);
		await assert.rejects(execute(denied.tools, "write", { path: target, content: "x" }, dir), /policy changed/);
		assert.deepEqual(failingAuthorize.calls[0].events, ["prepare", "authorize", "release"]);
		await assert.rejects(access(target), "no write may happen on either failure");
	});
});

test("sandboxed: write and edit share one mutation queue across helper processes", async () => {
	await withTempDir(async (dir) => {
		const target = join(dir, "ordered.txt");
		await writeFile(target, "a\nb\nc\n");
		const { pi, tools } = stubPi();
		const { sandbox } = stubSandbox({ sandboxed: true });
		registerFileTools(pi, sandbox);
		const [r1, r2] = await Promise.all([
			execute(tools, "edit", { path: target, edits: [{ oldText: "a", newText: "A" }] }, dir),
			execute(tools, "write", { path: target, content: "AA\nb\nc\n" }, dir),
		]);
		assert.match(resultText(r1), /Successfully replaced/);
		assert.match(resultText(r2), /Successfully wrote/);
		assert.equal(await readFile(target, "utf8"), "AA\nb\nc\n");
	});
});

test("sandboxed: edit renderer shows arguments only; result rendering stays inherited", () => {
	const { pi, renderers } = stubPi();
	const { sandbox } = stubSandbox({ sandboxed: true });
	registerEditRenderer(pi, sandbox);
	assert.equal(renderers.length, 1);
	const native = { renderCall: () => "native-call", renderResult: () => "native-result" };
	const resolved = renderers[0]("edit", () => native) as ToolRenderers;
	assert.notEqual(resolved.renderCall, native.renderCall);
	assert.equal(resolved.renderResult, native.renderResult);
	assert.equal(renderers[0]("read", () => native), native);
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
	const component = resolved.renderCall!(
		{ path: "/definitely/not/read.txt", edits: [{ oldText: "a", newText: "b" }] } as never,
		theme,
		{} as never,
	);
	assert.ok(component, "renderCall renders without reading the file");
});
