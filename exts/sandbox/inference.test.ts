import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Message, ToolCall, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { inferGrants, InferenceError } from "./inference.ts";
import { saveSmallModel } from "../shared/small-model.ts";

let failures = 0;
function check(name: string, condition: boolean): void {
	if (condition) console.log(`  ok  ${name}`);
	else {
		failures++;
		console.error(`FAIL  ${name}`);
	}
}

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "toolUse"): AssistantMessage {
	const usage: Usage = {
		input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	return {
		role: "assistant", content, api: "test-api", provider: "test", model: "tiny",
		usage, stopReason, timestamp: Date.now(),
	} as unknown as AssistantMessage;
}

function call(id: string, name: string, args: Record<string, unknown>): ToolCall {
	return { type: "toolCall", id, name, arguments: args } as ToolCall;
}

type Handler = (messages: Message[], callIndex: number) => AssistantMessage;

function fakeRegistry(handler: Handler) {
	const contexts: Array<{ systemPrompt?: string; tools?: Array<{ name: string }>; messages: Message[] }> = [];
	const options: Array<Record<string, unknown>> = [];
	let calls = 0;
	const streamSimple = (_model: unknown, context: (typeof contexts)[number], requestOptions: Record<string, unknown>) => {
		calls++;
		contexts.push(context);
		options.push(requestOptions);
		return { result: async () => handler(context.messages, calls - 1) };
	};
	// Each context repeats the full history; read tool results from the latest one only.
	const toolResults = () =>
		(contexts.at(-1)?.messages ?? [])
			.filter((message) => message.role === "toolResult")
			.map((message) => message as unknown as { toolName: string; isError: boolean; content: Array<{ text: string }> })
			.map((result) => ({
				toolName: result.toolName,
				isError: result.isError,
				text: result.content.map((part) => part.text).join(""),
			}));
	return { contexts, options, streamSimple, callCount: () => calls, toolResults };
}

function createCtx(cwd: string, streamSimple: unknown): ExtensionContext {
	const model = { provider: "test", id: "tiny" };
	return {
		hasUI: false,
		mode: "rpc",
		cwd,
		ui: { notify: () => {} },
		modelRegistry: {
			getAvailable: () => [model],
			hasConfiguredAuth: () => true,
			streamSimple,
		},
	} as unknown as ExtensionContext;
}

async function expectRejection(name: string, promise: Promise<unknown>, predicate: (error: unknown) => boolean): Promise<void> {
	try {
		await promise;
		check(name, false);
	} catch (error) {
		check(name, predicate(error));
	}
}

async function main(): Promise<void> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-inference-")));
	const home = join(root, "home");
	const cwd = join(home, "projects", "demo");
	const logs = join(home, "session-logs");
	const big = join(home, "big");
	const outside = join(root, "outside");
	const outsideWork = join(outside, "work");
	mkdirSync(join(cwd, "src"), { recursive: true });
	mkdirSync(logs, { recursive: true });
	mkdirSync(big, { recursive: true });
	mkdirSync(outsideWork, { recursive: true });
	writeFileSync(join(cwd, "README.md"), "demo project contents");
	writeFileSync(join(logs, "2026-07-01.jsonl"), "private log contents");
	for (let index = 0; index < 300; index++) writeFileSync(join(big, `file-${String(index).padStart(4, "0")}.txt`), "x");
	writeFileSync(join(outside, "secret.txt"), "top secret contents");
	writeFileSync(join(outsideWork, "notes.md"), "work notes");
	symlinkSync(outside, join(home, "link-to-outside"));

	const homeReal = realpathSync(home);
	const cwdReal = realpathSync(cwd);
	const logsReal = realpathSync(logs);
	const bigReal = realpathSync(big);
	const outsideWorkReal = realpathSync(outsideWork);

	const agentDir = join(root, "agent-dir");
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	saveSmallModel("test", "tiny", join(agentDir, "extensions", "small-model.json"));

	const previousHome = process.env.HOME;
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.HOME = home;
	process.env.PI_CODING_AGENT_DIR = agentDir;

	const signal = new AbortController().signal;
	const guidance = `Read logs under ~/session-logs, keep notes in ${outsideWork}, see https://example.com/a/b and x/y.`;

	try {
		const happy = fakeRegistry((_messages, index) => {
			if (index === 0) return assistant([call("l1", "list_directory", { path: homeReal })]);
			return assistant([call("s1", "submit_grants", { readRoots: [logsReal], writeRoots: [cwdReal] })]);
		});
		const grants = await inferGrants(createCtx(cwd, happy.streamSimple), guidance, signal);
		check(
			"submit_grants result is returned",
			JSON.stringify(grants) === JSON.stringify({ readRoots: [logsReal], writeRoots: [cwdReal] }),
		);

		const first = happy.contexts[0]!;
		const prompt = JSON.parse((first.messages[0] as { content: Array<{ text: string }> }).content[0]!.text) as {
			guidance: string; home: string; cwd: string; namedPaths: string[];
		};
		check("prompt carries the guidance text", prompt.guidance === guidance);
		check(
			"home, cwd and named paths are sent as separate trusted fields",
			prompt.home === homeReal && prompt.cwd === cwdReal &&
				prompt.namedPaths.length === 2 && prompt.namedPaths.includes(logsReal) && prompt.namedPaths.includes(outsideWorkReal),
		);
		check("only the two inference tools are offered and no transcript is sent",
			JSON.stringify((first.tools ?? []).map((tool) => tool.name)) === JSON.stringify(["list_directory", "submit_grants"]) &&
			first.messages.length === 1);
		const requestOptions = happy.options[0]!;
		check("requests are isolated and bounded",
			typeof requestOptions.sessionId === "string" && requestOptions.sessionId.startsWith("sandbox-inference-") &&
			requestOptions.cacheRetention === "none" && requestOptions.maxTokens === 4096 && requestOptions.signal instanceof AbortSignal);
		const homeListing = happy.toolResults()
			.filter((result) => result.toolName === "list_directory" && !result.isError)
			.map((result) => JSON.parse(result.text) as { path: string; entries: Array<Record<string, unknown>> })
			.find((listing) => listing.path === homeReal);
		check("listings report names and types only, never contents",
			homeListing !== undefined &&
				homeListing.entries.every((entry) => JSON.stringify(Object.keys(entry).sort()) === JSON.stringify(["name", "type"])) &&
				homeListing.entries.some((entry) => entry.name === "link-to-outside" && entry.type === "symlink") &&
				!happy.toolResults().some((result) => result.text.includes("private log contents") || result.text.includes("top secret contents")));

		const named = fakeRegistry((_messages, index) => {
			if (index === 0) return assistant([call("l1", "list_directory", { path: outsideWorkReal })]);
			return assistant([call("s1", "submit_grants", { readRoots: [outsideWorkReal], writeRoots: [] })]);
		});
		const namedResult = await inferGrants(createCtx(cwd, named.streamSimple), guidance, signal);
		check("a path named in the guidance is listable and proposable",
			namedResult.readRoots.length === 1 &&
				named.toolResults().some((result) => !result.isError && result.text.includes("notes.md")));

		const escape = fakeRegistry((_messages, index) => {
			if (index === 0) return assistant([call("l1", "list_directory", { path: join(homeReal, "link-to-outside") })]);
			if (index === 1) return assistant([call("l2", "list_directory", { path: join(root, "nonexistent-outside", "x") })]);
			return assistant([call("s1", "submit_grants", { readRoots: [], writeRoots: [] })]);
		});
		const escapeResult = await inferGrants(createCtx(cwd, escape.streamSimple), "local work", signal);
		const escapeErrors = escape.toolResults().filter((result) => result.isError).map((result) => result.text);
		check("symlink escapes and outside paths are rejected before probing",
			JSON.stringify(escapeResult) === JSON.stringify({ readRoots: [], writeRoots: [] }) &&
				escapeErrors.length === 2 && escapeErrors.every((text) => text.includes("outside the allowed discovery roots")));

		const bounded = fakeRegistry((_messages, index) => {
			if (index === 0) return assistant([call("l1", "list_directory", { path: bigReal })]);
			return assistant([call("s1", "submit_grants", { readRoots: [], writeRoots: [] })]);
		});
		await inferGrants(createCtx(cwd, bounded.streamSimple), "look in ~/big", signal);
		const bigListing = bounded.toolResults()
			.map((result) => { try { return JSON.parse(result.text); } catch { return undefined; } })
			.find((payload) => payload?.path === bigReal);
		check("listings stop at the entry bound", bigListing?.truncated === true && bigListing.entries.length === 200);

		const looping = fakeRegistry(() => assistant([call("l", "list_directory", { path: homeReal })]));
		await expectRejection("a model that never submits fails with InferenceError",
			inferGrants(createCtx(cwd, looping.streamSimple), "local work", signal),
			(error) => error instanceof InferenceError && error.message.includes("submit_grants"));
		check("the listing budget is enforced",
			looping.callCount() > 8 && looping.toolResults().some((result) => result.isError && result.text.includes("budget exhausted")));

		const submits: Array<Record<string, unknown>> = [
			{ readRoots: "nope", writeRoots: [] },
			{ readRoots: ["relative/path"], writeRoots: [] },
			{ readRoots: [logsReal, logsReal], writeRoots: [] },
			{ readRoots: [], writeRoots: [], extra: [] },
		];
		for (const [index, args] of submits.entries()) {
			const registry = fakeRegistry(() => assistant([call("s", "submit_grants", args)]));
			await expectRejection(`invalid submit_grants #${index} is rejected whole`,
				inferGrants(createCtx(cwd, registry.streamSimple), "local work", signal),
				(error) => error instanceof InferenceError);
		}

		const textOnly = fakeRegistry(() =>
			assistant([{ type: "text", text: '```json\n{"readRoots":["/a"],"writeRoots":["/b"]}\n```' }], "stop"));
		const textResult = await inferGrants(createCtx(cwd, textOnly.streamSimple), "local work", signal);
		check("a text JSON response is parsed as a fallback",
			JSON.stringify(textResult) === JSON.stringify({ readRoots: ["/a"], writeRoots: ["/b"] }));

		const overLimit = fakeRegistry(() => assistant([call("s", "submit_grants", { readRoots: [], writeRoots: [] })]));
		await expectRejection("over-limit guidance is rejected without inference",
			inferGrants(createCtx(cwd, overLimit.streamSimple), "x".repeat(8_001), signal),
			(error) => error instanceof InferenceError && error.message.includes("guidance exceeds"));
		check("no model request happens for over-limit guidance", overLimit.callCount() === 0);

		const emptyAgentDir = join(root, "empty-agent-dir");
		mkdirSync(emptyAgentDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = emptyAgentDir;
		await expectRejection("a missing small model throws InferenceError",
			inferGrants(createCtx(cwd, fakeRegistry(() => assistant([])).streamSimple), "local work", signal),
			(error) => error instanceof InferenceError && error.message.includes("no small model"));
		process.env.PI_CODING_AGENT_DIR = agentDir;

		const preAborted = new AbortController();
		preAborted.abort();
		const aborted = fakeRegistry(() => assistant([call("s", "submit_grants", { readRoots: [], writeRoots: [] })]));
		await expectRejection("a pre-aborted signal throws AbortError",
			inferGrants(createCtx(cwd, aborted.streamSimple), "local work", preAborted.signal),
			(error) => error instanceof Error && error.name === "AbortError");
		check("no model request happens after an abort", aborted.callCount() === 0);
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	}

	if (failures > 0) {
		console.error(`\n${failures} check(s) failed`);
		process.exit(1);
	}
	console.log("\nall checks passed");
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
