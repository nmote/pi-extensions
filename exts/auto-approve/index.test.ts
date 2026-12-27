import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	AUTO_APPROVE_STAT_CHANNEL,
	AUTO_APPROVE_STATE_CHANNEL,
	AUTO_APPROVE_TASK_CHANNEL,
	parseAutoApproveStat,
	SUBAGENT_TOKEN_ENV,
	SUBAGENT_RUN_ID_ENV,
	SUBAGENT_TASK_COMMAND,
	taskPolicyAck,
} from "../shared/subagent-protocol.ts";
import { getDocsPath, getExamplesPath, getPackageDir, getReadmePath } from "@earendil-works/pi-coding-agent";
import { saveEvaluatorEffort } from "./config.ts";
import { isEvalLogRecord } from "./eval-log.ts";
import { APPROVAL_GUIDANCE_CHANNEL } from "../shared/approval-guidance.ts";
import autoApprove from "./index.ts";
import subagents from "../background-tasks/index.ts";
import { scopeInstruction } from "./rules.ts";

let failures = 0;
function check(name: string, condition: boolean): void {
	if (condition) console.log(`  ok  ${name}`);
	else {
		failures++;
		console.error(`FAIL  ${name}`);
	}
}

async function bounded<T>(work: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error("Concurrent approval test timed out")), 3000);
	});
	try {
		return await Promise.race([work, timeout]);
	} finally {
		clearTimeout(timer!);
	}
}

function deferredDialogs() {
	let active = 0;
	let maxActive = 0;
	const opened: Array<{
		title: string;
		choices: string[];
		signal?: AbortSignal;
		answer(choice?: string): void;
		fail(): void;
	}> = [];
	return {
		opened,
		get maxActive() { return maxActive; },
		select(title: string, choices: string[], options?: { signal?: AbortSignal }): Promise<string | undefined> {
			return new Promise((resolve, reject) => {
				active++;
				maxActive = Math.max(maxActive, active);
				let closed = false;
				const close = () => {
					if (!closed) active--;
					closed = true;
					options?.signal?.removeEventListener("abort", close);
				};
				options?.signal?.addEventListener("abort", close, { once: true });
				opened.push({
					title,
					choices,
					signal: options?.signal,
					// Responses can arrive after cancellation, as with RPC clients.
					answer(choice) { close(); resolve(choice); },
					fail() { close(); reject(new Error("Dialog failed")); },
				});
			});
		},
	};
}

const flushDialogs = () => new Promise<void>((resolve) => setImmediate(resolve));

async function main(): Promise<void> {
	const temp = mkdtempSync(join(tmpdir(), "pi-auto-approve-index-test-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousSubagentToken = process.env[SUBAGENT_TOKEN_ENV];
	try {
		process.env.PI_CODING_AGENT_DIR = temp;
		delete process.env[SUBAGENT_TOKEN_ENV];
		mkdirSync(join(temp, "extensions"), { recursive: true });
		const configFile = join(temp, "extensions", "auto-approve.json");
		const importedFile = join(temp, "extensions", "auto-approve-base.json");
		writeFileSync(importedFile, JSON.stringify({ evaluator: { reasoningEffort: "low" } }));
		writeFileSync(
			configFile,
			JSON.stringify({
				imports: ["./auto-approve-base.json"],
				defaultMode: "auto",
				context: [{ tool: "web_fetch", instructions: "web fetch policy" }],
				writeRoots: ["../configured-write"],
				readRoots: ["../configured-read", "/shared"],
			}),
		);
		writeFileSync(
			join(temp, "extensions", "small-model.json"),
			JSON.stringify({ provider: "test", model: "small" }),
		);

		const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
		const eventHandlers = new Map<string, Array<(data: any) => void>>();
		const tools = new Map<string, any>();
		const commands = new Map<string, any>();
		const entries: Array<{ customType: string; data: unknown }> = [];
		const usageRecords: Array<{ kind: string; provider: string; model: string; usage: unknown; note?: string }> = [];
		const notices: string[] = [];
		const statuses: Array<{ key: string; value: string | undefined }> = [];
		let selection: string | undefined = "Approve once";
		let select: (title: string, choices: string[], options?: { signal?: AbortSignal }) => Promise<string | undefined> = async () => selection;
		const pi = {
			events: {
				on(name: string, handler: (data: any) => void) {
					eventHandlers.set(name, [...(eventHandlers.get(name) ?? []), handler]);
				},
				emit(name: string, data: any) {
					for (const handler of eventHandlers.get(name) ?? []) handler(data);
				},
			},
			registerFlag() {},
			registerShortcut() {},
			registerToolRenderer() {},
			registerTool(tool: any) { tools.set(tool.name, tool); },
			registerCommand(name: string, command: any) { commands.set(name, command); },
			on(name: string, handler: (event: any, ctx: any) => any) {
				handlers.set(name, [...(handlers.get(name) ?? []), handler]);
			},
			appendEntry(customType: string, data: unknown) { entries.push({ customType, data }); },
			appendUsage(record: { kind: string; provider: string; model: string; usage: unknown; note?: string }) { usageRecords.push(record); },
			getFlag() { return undefined; },
			getAllTools() { return [{ name: "bash" }, { name: "web_fetch" }]; },
		};
		autoApprove(pi as any);

		const promptHook = handlers.get("before_agent_start")?.[0];
		if (!promptHook) throw new Error("before_agent_start handler was not registered");
		const promptEvent = {
			systemPrompt: "base prompt",
			systemPromptOptions: {
				selectedTools: ["bash", "edit"],
				promptGuidelines: ["Existing guidance"],
				sections: { other: "Other context" },
			},
		};
		check("prompt hook does not replace the system prompt", promptHook(promptEvent, {}) === undefined);
		const guidelines = promptEvent.systemPromptOptions.promptGuidelines;
		check(
			"inline-script guidance is general even without the approval tool",
			guidelines.length === 2 && guidelines[0] === "Existing guidance" &&
				guidelines[1].includes("small ad-hoc scripts") &&
				guidelines[1].includes("python3 - <<'EOF'") &&
				guidelines[1].includes("Prefer `edit`") &&
				promptEvent.systemPrompt === "base prompt" &&
				promptEvent.systemPromptOptions.sections.other === "Other context",
		);
		promptHook(promptEvent, {});
		check("repeated prompt hooks do not accumulate guidance", guidelines.length === 2);
		const freshEvent = { systemPromptOptions: { promptGuidelines: [] as string[] } };
		promptHook(freshEvent, {});
		check("fresh turns receive the same guidance", freshEvent.systemPromptOptions.promptGuidelines[0] === guidelines[1]);

		const scope = scopeInstruction(
			"/workspace",
			["../configured-write"],
			[
				join(temp, "skills"),
				join(temp, "install"),
				getReadmePath(),
				getDocsPath(),
				getExamplesPath(),
				join(getPackageDir(), "CHANGELOG.md"),
				"../configured-read",
				"/shared",
			],
			homedir(),
		);
		const command = "dangerous-command";
		const cachedReview = {
			type: "custom",
			customType: "auto-approve-evaluation",
			data: {
				tool: "bash",
				command,
				input: { command },
				instructions: [scope],
				effort: "low",
				evaluator: "chat model (managed by /small-model)",
				output: { decision: "review", reason: "consequential operation" },
			},
		};
		const metadataPath = ".git/config";
		const cachedMetadataReview = {
			type: "custom",
			customType: "auto-approve-evaluation",
			data: {
				tool: "write",
				command: metadataPath,
				input: { path: metadataPath, content: "" },
				instructions: [scope],
				effort: "low",
				evaluator: "chat model (managed by /small-model)",
				output: { decision: "review", reason: "repository metadata" },
			},
		};
		const evaluatorRequests: Array<{ systemPrompt: string; messages: Array<{ content: Array<{ text: string }> }> }> = [];
		const evaluatorEfforts: string[] = [];
		let resumedEntries: Array<{ type: string; customType: string; data: unknown }> | undefined;
		const allowUsage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110,
			cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 } };
		const allowResponse = { stopReason: "stop", content: [{ type: "text", text: '{"decision":"allow","reason":"ok"}' }],
			provider: "test", model: "small", responseModel: "small-physical", usage: allowUsage };
		let evaluatorResponse: { stopReason: string; content: unknown[]; provider?: string; model?: string; responseModel?: string; usage?: unknown } = allowResponse;
		let onEvaluate: (() => void) | undefined;
		const ctx = {
			cwd: "/workspace",
			hasUI: true,
			modelRegistry: {
				getAvailable: () => [{ provider: "test", id: "small" }],
				hasConfiguredAuth: () => true,
				streamSimple: (_model: unknown, request: (typeof evaluatorRequests)[number], options: { reasoning: string }) => {
					evaluatorRequests.push(request);
					evaluatorEfforts.push(options.reasoning);
					return { result: async () => { onEvaluate?.(); return evaluatorResponse; } };
				},
			},
			sessionManager: {
				getSessionId: () => "test-session",
				getEntries: () => resumedEntries ?? [cachedReview, cachedMetadataReview],
				getBranch: () => resumedEntries ?? [cachedReview, cachedMetadataReview],
				getLeafId: () => null,
			},
			ui: {
				theme: { fg: (_color: string, text: string) => text },
				setStatus(key: string, value: string | undefined) { statuses.push({ key, value }); },
				setWidget() {},
				notify(message: string) { notices.push(message); },
				select: (title: string, choices: string[], options?: { signal?: AbortSignal }) => select(title, choices, options),
			},
		};
		await handlers.get("session_start")?.[0]?.({}, ctx);
		check("mode footer is bracketed", statuses.at(-1)?.value === "[🤖 auto]");
		const gate = handlers.get("tool_call")?.[0];
		if (!gate) throw new Error("tool_call handler was not registered");

		check(
			"read within cwd is approved without evaluation",
			(await gate({ toolName: "read", input: { path: "src/file.ts" } }, ctx)) === undefined,
		);
		check(
			"read within readRoots is approved without evaluation",
			(await gate({ toolName: "read", input: { path: "/shared/file.ts" } }, ctx)) === undefined &&
				evaluatorRequests.length === 0,
		);
		const installDocReads = [
			join(temp, "install", "releases", "1.0.0", "node_modules", "pi", "package.json"),
			join(getDocsPath(), "extensions.md"),
			join(getExamplesPath(), "extensions/main.ts"),
			getReadmePath(),
			join(getPackageDir(), "CHANGELOG.md"),
		];
		const installDocResults = await Promise.all(
			installDocReads.map((path) => gate({ toolName: "read", input: { path } }, ctx)),
		);
		check(
			"reads of the Pi install dir and the running installation's docs/examples are approved without evaluation",
			installDocResults.every((result) => result === undefined) && evaluatorRequests.length === 0,
		);
		for (const metadata of [".git", ".hg"]) {
			for (const path of [`${metadata}/config`, `/shared/x/${metadata}/config`]) {
				check(
					`read of ${path} is approved without evaluation`,
					(await gate({ toolName: "read", input: { path } }, ctx)) === undefined && evaluatorRequests.length === 0,
				);
			}
		}
		await gate({ toolName: "write", input: { path: "/shared/x/.git/config", content: "" } }, ctx);
		check("write of .git within readRoots is evaluated", evaluatorRequests.length === 1);
		check("gate brackets and clears evaluation status", statuses.at(-2)?.value === "[evaluating…]" && statuses.at(-1)?.value === undefined);
		await gate({ toolName: "write", input: { path: "/shared/file.ts", content: "" } }, ctx);
		check(
			"write within readRoots is evaluated with the path scope",
			evaluatorRequests.length === 2 &&
				!!evaluatorRequests[1]?.systemPrompt.includes(
					`Read-only roots: ${join(temp, "skills")}, ${join(temp, "install")}, ${getReadmePath()}, ${getDocsPath()}, ${getExamplesPath()}, ${join(getPackageDir(), "CHANGELOG.md")}, /configured-read, /shared.`,
				),
		);
		await gate({ toolName: "write", input: { path: join(getExamplesPath(), "new/x.ts"), content: "" } }, ctx);
		check(
			"write within the install docs is evaluated, not auto-approved",
			evaluatorRequests.length === 3,
		);
		symlinkSync(getDocsPath(), join(temp, "docs-link"), "dir");
		await gate({ toolName: "read", input: { path: join(temp, "docs-link", "extensions.md") } }, ctx);
		check(
			"read of install docs through a symlink outside the roots is evaluated",
			evaluatorRequests.length === 4,
		);
		await gate({ toolName: "read", input: { path: join(temp, "extensions", "auto-approve.json") } }, ctx);
		check(
			"read within the agent dir outside skills/docs is evaluated",
			evaluatorRequests.length === 5,
		);
		process.env[SUBAGENT_TOKEN_ENV] = "child-token";
		const noticesBeforeChildStat = notices.length;
		const metadataWrite = await gate({ toolName: "write", input: { path: metadataPath, content: "" } }, ctx);
		delete process.env[SUBAGENT_TOKEN_ENV];
		check("write within .git falls through to evaluation", metadataWrite?.reason.includes("repository metadata"));
		check(
			"child stat increments are reported to the parent",
			notices.length === noticesBeforeChildStat + 1 &&
				parseAutoApproveStat(notices.at(-1) ?? "", "child-token") === "softRejections",
		);

		const first = await gate({ toolName: "bash", input: { command } }, ctx);
		const firstId = /requestId "([^"]+)"/.exec(first?.reason ?? "")?.[1];
		check(
			"evaluator review is rejected without prompting",
			!!first?.block && !!firstId && !!first?.reason.includes("Pursue a safer approach"),
		);

		const approvalTool = tools.get("request_tool_approval");
		check("registers an explicit escalation tool", !!approvalTool);
		check(
			"escalation tool bypasses evaluation but not the original call",
			(await gate({ toolName: "request_tool_approval", input: { requestId: firstId, justification: "needed" } }, ctx)) === undefined,
		);

		const approved = await approvalTool.execute("approval-1", { requestId: firstId, justification: "No safer path" }, undefined, undefined, ctx);
		check("approved escalation tells the agent to retry", approved.content[0].text.includes("Retry"));
		const retryEvent = { toolName: "bash", input: { command } };
		check("one-shot approval permits one exact retry", (await gate(retryEvent, ctx)) === undefined);
		check(
			"approved arguments are locked against later handlers",
			Object.isFrozen(retryEvent.input) && Object.getOwnPropertyDescriptor(retryEvent, "input")?.writable === false,
		);

		const originalNow = Date.now;
		try {
			const parallelA = await gate({ toolName: "bash", input: { command } }, ctx);
			const later = originalNow() + 24 * 60 * 60 * 1000;
			Date.now = () => later;
			const parallelB = await gate({ toolName: "bash", input: { command } }, ctx);
			const parallelIdA = /requestId "([^"]+)"/.exec(parallelA?.reason ?? "")?.[1];
			const parallelIdB = /requestId "([^"]+)"/.exec(parallelB?.reason ?? "")?.[1];
			const delayed = await approvalTool.execute("approval-2", { requestId: parallelIdA, justification: "First call" }, undefined, undefined, ctx);
			check("approval requests survive elapsed time and further rejections", delayed.content[0].text.startsWith("Approved once"));
			const reused = await approvalTool.execute("approval-reused", { requestId: parallelIdA, justification: "First call" }, undefined, undefined, ctx);
			check("approval request IDs are single-use", reused.content[0].text.includes("invalid"));
			await approvalTool.execute("approval-3", { requestId: parallelIdB, justification: "Second call" }, undefined, undefined, ctx);
			check("two exact approvals grant two retries", (await gate({ toolName: "bash", input: { command } }, ctx)) === undefined);
			check("exact approval count is not collapsed", (await gate({ toolName: "bash", input: { command } }, ctx)) === undefined);
		} finally {
			Date.now = originalNow;
		}

		const cancellable = await gate({ toolName: "bash", input: { command } }, ctx);
		const cancellableId = /requestId "([^"]+)"/.exec(cancellable?.reason ?? "")?.[1];
		selection = undefined;
		await approvalTool.execute("approval-4", { requestId: cancellableId, justification: "Maybe needed" }, undefined, undefined, ctx);
		const afterCancel = await gate({ toolName: "bash", input: { command } }, ctx);
		const denialId = /requestId "([^"]+)"/.exec(afterCancel?.reason ?? "")?.[1];
		check("cancelling approval does not seal the call", !!denialId);

		selection = "Deny";
		await approvalTool.execute("approval-5", { requestId: denialId, justification: "Still needed" }, undefined, undefined, ctx);
		const denied = await gate({ toolName: "bash", input: { command } }, ctx);
		check("human denial seals the exact call for the session", denied?.reason.includes("user denied this exact call"));

		process.env[SUBAGENT_TOKEN_ENV] = "child-token";
		const noticesBeforeImportedStat = notices.length;
		pi.events.emit(AUTO_APPROVE_STAT_CHANNEL, { stat: "evaluatorAllows" });
		pi.events.emit(AUTO_APPROVE_STAT_CHANNEL, { stat: "unknown" });
		delete process.env[SUBAGENT_TOKEN_ENV];
		check("imported child stats are not reported back to the parent", notices.length === noticesBeforeImportedStat);

		await commands.get("auto").handler("stats", ctx);
		const stats = notices.at(-1) ?? "";
		check(
			"stats report rejection, escalation, approval, and denial counts",
			stats.includes("evaluator allows: 6") &&
				stats.includes("soft rejections: 6") &&
				stats.includes("escalations: 5") &&
				stats.includes("human approvals: 3") &&
				stats.includes("human denials: 1"),
		);
		check("stats snapshots are persisted", entries.some((entry) => entry.customType === "auto-approve-stats"));

		await commands.get("auto").handler('test web_fetch {"url":"https://example.com/"}', ctx);
		check("test command brackets and clears evaluation status", statuses.at(-2)?.value === "[evaluating…]" && statuses.at(-1)?.value === undefined);
		const toolTest = evaluatorRequests.at(-1);
		const toolTestData = toolTest?.messages[0]?.content[0]?.text ?? "";
		check(
			"test evaluates a registered tool with JSON arguments and its context",
			toolTestData.includes("tool: web_fetch") &&
				toolTestData.includes('"url": "https://example.com/"') &&
				!!toolTest?.systemPrompt.includes("web fetch policy") &&
				(notices.at(-1) ?? "").startsWith("Evaluator verdict (web_fetch): ALLOW"),
		);

		await commands.get("auto").handler('test echo {"url":1}', ctx);
		check(
			"test treats JSON after an unregistered name as a bash command",
			(evaluatorRequests.at(-1)?.messages[0]?.content[0]?.text ?? "").includes('"command": "echo {\\"url\\":1}"'),
		);

		const flakyCall = { toolName: "bash", input: { command: "flaky-evaluation" } };
		evaluatorResponse = { stopReason: "aborted", content: [] };
		const failed = await gate(flakyCall, ctx);
		check(
			"evaluator failure invites a retry or escalation",
			!!failed?.block &&
				/retry/i.test(failed.reason) &&
				/requestId "[^"]+"/.test(failed.reason) &&
				!failed.reason.includes("evaluator requested review") &&
				!failed.reason.includes("Pursue a safer approach"),
		);
		evaluatorResponse = allowResponse;
		const requestsBeforeRetry = evaluatorRequests.length;
		check(
			"identical retry after failure is evaluated afresh",
			(await gate(flakyCall, ctx)) === undefined && evaluatorRequests.length > requestsBeforeRetry,
		);

		await commands.get("auto").handler("", ctx);
		check("status shows evaluator effort", (notices.at(-1) ?? "").includes("evaluator effort: low"));
		const effortCall = { toolName: "bash", input: { command: "effort-cache-check" } };
		await gate(effortCall, ctx);
		const beforeEffortChange = evaluatorRequests.length;
		await gate(effortCall, ctx);
		check("same effort reuses a cached verdict", evaluatorRequests.length === beforeEffortChange);
		await commands.get("auto").handler("effort high", ctx);
		const savedConfig = JSON.parse(readFileSync(configFile, "utf8"));
		check(
			"effort is saved locally without changing imports or other settings",
			savedConfig.evaluator.reasoningEffort === "high" &&
				savedConfig.imports[0] === "./auto-approve-base.json" &&
				savedConfig.readRoots[1] === "/shared" &&
				JSON.parse(readFileSync(importedFile, "utf8")).evaluator.reasoningEffort === "low",
		);
		await gate(effortCall, ctx);
		check(
			"changing effort invalidates cached verdicts and passes the chosen effort",
			evaluatorRequests.length === beforeEffortChange + 1 && evaluatorEfforts.at(-1) === "high",
		);
		await commands.get("auto").handler("effort invalid", ctx);
		check("invalid effort leaves selection unchanged", (notices.at(-1) ?? "").includes("Usage: /auto effort") && evaluatorEfforts.at(-1) === "high");
		writeFileSync(configFile, "{oops");
		await commands.get("auto").handler("effort low", ctx);
		await commands.get("auto").handler("", ctx);
		check(
			"failed save leaves effort unchanged and preserves the file",
			(notices.at(-1) ?? "").includes("evaluator effort: high") && readFileSync(configFile, "utf8") === "{oops",
		);
		writeFileSync(configFile, `${JSON.stringify(savedConfig)}\n`);
		const headless = { ...ctx, hasUI: false };
		await commands.get("auto").handler("effort", headless);
		check("headless picker reports direct syntax", (notices.at(-1) ?? "").includes("Usage: /auto effort"));
		selection = "medium";
		await commands.get("auto").handler("effort", ctx);
		await commands.get("auto").handler('test printf effort', ctx);
		check("picker and test command use selected effort", evaluatorEfforts.at(-1) === "medium");
		selection = undefined;
		await commands.get("auto").handler("effort", ctx);
		await commands.get("auto").handler("", ctx);
		check("cancelled picker keeps the current effort", (notices.at(-1) ?? "").includes("evaluator effort: medium"));
		resumedEntries = [...entries.map((entry) => ({ type: "custom", ...entry }))];
		await handlers.get("session_start")?.[0]?.({}, ctx);
		await commands.get("auto").handler("", ctx);
		check("effort persists on resume", (notices.at(-1) ?? "").includes("evaluator effort: medium"));
		const beforeResumedCall = evaluatorRequests.length;
		await gate(effortCall, ctx);
		check(
			"resume excludes verdicts from older efforts",
			evaluatorRequests.length === beforeResumedCall + 1 && evaluatorEfforts.at(-1) === "medium",
		);
		const resumeEffortCall = { toolName: "bash", input: { command: "resume-cache-check" } };
		await gate(resumeEffortCall, ctx);
		resumedEntries = [...entries.map((entry) => ({ type: "custom", ...entry }))];
		saveEvaluatorEffort("high", configFile);
		await handlers.get("session_start")?.[0]?.({}, ctx);
		await commands.get("auto").handler("", ctx);
		check("resume uses the latest global setting", (notices.at(-1) ?? "").includes("evaluator effort: high"));
		const beforeExternalChange = evaluatorRequests.length;
		await gate(resumeEffortCall, ctx);
		check(
			"resume does not reuse a verdict cached at another effort",
			evaluatorRequests.length === beforeExternalChange + 1 && evaluatorEfforts.at(-1) === "high",
		);

		const childCtx = { ...ctx, cwd: "/workspace/child" };
		const requestsBeforeChildWrites = evaluatorRequests.length;
		await gate({ toolName: "write", input: { path: "src/new.ts", content: "" } }, childCtx);
		await gate({ toolName: "edit", input: { path: "src/old.ts", edits: [] } }, childCtx);
		await gate({ toolName: "write", input: { path: "../configured-write/out.ts", content: "" } }, childCtx);
		await gate({ toolName: "read", input: { path: "../configured-read/input.ts" } }, childCtx);
		check(
			"child file scope uses its cwd plus configured relative roots",
			evaluatorRequests.length === requestsBeforeChildWrites,
		);
		await gate({ toolName: "write", input: { path: "/workspace/supervisor/out.ts", content: "" } }, childCtx);
		await gate({ toolName: "edit", input: { path: "/workspace/sibling/file.ts", edits: [] } }, childCtx);
		check(
			"supervisor and sibling paths outside child scope receive normal evaluation",
			evaluatorRequests.length === requestsBeforeChildWrites + 2,
		);
		check(
			"evaluator instructions name the child cwd and configured root as writable",
			!!evaluatorRequests.at(-1)?.systemPrompt.includes(
				"Writable roots: /workspace/child, /workspace/configured-write.",
			),
		);

		// Deliberately not realpath'd: the macOS tmpdir is itself a symlink.
		const links = join(temp, "links");
		mkdirSync(join(links, "real"), { recursive: true });
		mkdirSync(join(links, "outside"));
		writeFileSync(join(links, "real", "file"), "");
		writeFileSync(join(links, "outside", "secret"), "");
		symlinkSync("real", join(links, "root"));
		symlinkSync("../outside/secret", join(links, "real", "escape"));
		symlinkSync("../outside", join(links, "real", "escdir"));
		symlinkSync("../outside/missing", join(links, "real", "dangling"));
		const linkCtx = { ...ctx, cwd: join(links, "root") };
		const evaluated = async (toolName: string, input: Record<string, unknown>) => {
			const before = evaluatorRequests.length;
			await gate({ toolName, input }, linkCtx);
			return evaluatorRequests.length > before;
		};
		check("read through a symlinked cwd is approved without evaluation", !(await evaluated("read", { path: "file" })));
		check(
			"write under missing directories is approved without evaluation",
			!(await evaluated("write", { path: "new/dir/x.txt", content: "" })),
		);
		check(
			"read through an escaping symlink is evaluated with its resolved path",
			(await evaluated("read", { path: "escape" })) &&
				!!evaluatorRequests.at(-1)?.systemPrompt.includes(realpathSync(join(links, "outside", "secret"))),
		);
		check(
			"write under an escaping symlinked directory is evaluated",
			await evaluated("write", { path: "escdir/new.txt", content: "" }),
		);
		check("write through a dangling symlink is evaluated", await evaluated("write", { path: "dangling", content: "" }));
		for (const metadata of [".git", ".hg"]) {
			mkdirSync(join(links, "real", metadata));
			writeFileSync(join(links, "real", metadata, "config"), "");
			symlinkSync(`${metadata}/config`, join(links, "real", `${metadata}-link`));
			check("in-scope metadata symlink reads are approved", !(await evaluated("read", { path: `${metadata}-link` })));
			check("metadata symlink writes are evaluated", await evaluated("write", { path: `${metadata}-link`, content: "" }));
			check("direct metadata edits are evaluated", await evaluated("edit", { path: `${metadata}/config`, edits: [] }));
		}

		process.env[SUBAGENT_TOKEN_ENV] = "child-token";
		const previousRunId = process.env[SUBAGENT_RUN_ID_ENV];
		try {
			process.env[SUBAGENT_RUN_ID_ENV] = "child-id";
			subagents(pi as any);
		} finally {
			if (previousRunId === undefined) delete process.env[SUBAGENT_RUN_ID_ENV];
			else process.env[SUBAGENT_RUN_ID_ENV] = previousRunId;
		}
		check("standby children disable cache warming", handlers.get("cache_warming_decision")?.[0]?.({}, ctx)?.action === "stop");
		const noticesBeforePolicy = notices.length;
		await commands.get(SUBAGENT_TASK_COMMAND).handler("child-token yolo", { ...ctx, mode: "rpc" });
		check("child policy update emits only its internal acknowledgement", notices.length === noticesBeforePolicy + 1 && notices.at(-1) === taskPolicyAck("child-token", "yolo"));
		await commands.get("auto").handler("manual", ctx);
		check("explicit mode changes still announce", notices.at(-1) === "Auto-approve mode: ✋ manual");
		let acknowledged = false;
		const beginTask = (mode: string, token = "child-token") => {
			acknowledged = false;
			pi.events.emit(AUTO_APPROVE_TASK_CHANNEL, { token, mode, ctx, respond: () => { acknowledged = true; } });
		};
		const currentMode = () => {
			let mode: string | undefined;
			pi.events.emit(AUTO_APPROVE_STATE_CHANNEL, { respond: (state: { mode: string }) => { mode = state.mode; } });
			return mode;
		};
		beginTask("yolo");
		check("managed task synchronizes approval mode", acknowledged && currentMode() === "yolo");
		beginTask("manual", "wrong-token");
		check("policy update rejects wrong child token", !acknowledged && currentMode() === "yolo");
		beginTask("manual");
		selection = "Approve (always this exact call this session)";
		const rememberedCall = { toolName: "bash", input: { command: "remembered-across-tasks" } };
		await gate(rememberedCall, ctx);
		beginTask("manual");
		selection = "Deny";
		check("always-allow survives task boundaries", (await gate({ ...rememberedCall, input: { ...rememberedCall.input } }, ctx)) === undefined);

		beginTask("auto");
		evaluatorResponse = { stopReason: "stop", content: [{ type: "text", text: '{"decision":"review","reason":"needs approval"}' }] };
		const oneShotCall = { toolName: "bash", input: { command: "one-shot-task-boundary" } };
		const rejected = await gate(oneShotCall, ctx);
		const oneShotId = /requestId "([^"]+)"/.exec(rejected.reason)?.[1];
		selection = "Approve once";
		await approvalTool.execute("task-once", { requestId: oneShotId, justification: "needed" }, undefined, undefined, ctx);
		const pendingCall = await gate({ toolName: "bash", input: { command: "pending-task-boundary" } }, ctx);
		const pendingId = /requestId "([^"]+)"/.exec(pendingCall.reason)?.[1];
		beginTask("auto");
		check("one-shot allowance expires at task boundary", (await gate(oneShotCall, ctx))?.block === true);
		const invalid = await approvalTool.execute("old-task", { requestId: pendingId, justification: "needed" }, undefined, undefined, ctx);
		check("old task approval requests are cleared", invalid.content[0].text.includes("invalid"));

		await bounded((async () => {
			const call = (command: string) => ({ toolName: "bash", input: { command } });
			const request = async (command: string) => {
				const rejection = await gate(call(command), ctx);
				const requestId = /requestId "([^"]+)"/.exec(rejection?.reason ?? "")?.[1];
				if (!requestId) throw new Error(`No approval request for ${command}`);
				return { requestId, justification: command };
			};
			const escalate = (params: { requestId: string; justification: string }, signal?: AbortSignal) =>
				approvalTool.execute(params.justification, params, signal, undefined, ctx);
			const humans = () => entries.filter((entry) => entry.customType === "auto-approve-memo" || entry.customType === "auto-approve-human-deny" ||
				(entry.customType === "auto-approve-stats" && (entry.data as any).humanApprovals > 0));

			let dialogs = deferredDialogs();
			select = dialogs.select;
			const denied = call("headless-escalation");
			const rejection = await gate(denied, headless);
			const requestId = /requestId "([^"]+)"/.exec(rejection.reason)?.[1];
			const unavailable = await approvalTool.execute("headless", { requestId, justification: "needed" }, undefined, undefined, headless);
			check("headless escalation cannot authorize a rejected call", rejection.block && unavailable.content[0].text.includes("unavailable") &&
				(await gate(denied, headless))?.block && dialogs.opened.length === 0);

			const requests = await Promise.all(["fifo-once", "fifo-deny", "fifo-third"].map(request));
			const results = requests.map((params) => escalate(params));
			await flushDialogs();
			check("concurrent escalations open only the first dialog", dialogs.opened.length === 1 && dialogs.opened[0].title.includes("fifo-once"));
			check("escalations offer one-shot approval, guidance editing/loading, and denial in order",
				JSON.stringify(dialogs.opened[0].choices) === JSON.stringify(["Approve once", "Approve once + edit session guidance…", "Approve once + load guidance preset…", "Deny"]));
			dialogs.opened[0].answer("Approve once");
			await flushDialogs();
			check("second approval follows the first", dialogs.opened.length === 2 && dialogs.opened[1].title.includes("fifo-deny"));
			dialogs.opened[1].answer("Deny");
			await flushDialogs();
			check("third approval follows denial", dialogs.opened.length === 3 && dialogs.opened[2].title.includes("fifo-third"));
			dialogs.opened[2].answer("Approve once");
			const completed = await Promise.all(results);
			check("concurrent approvals settle with their own decisions", completed[0].content[0].text.startsWith("Approved once") &&
				completed[1].content[0].text.startsWith("Denied") && completed[2].content[0].text.startsWith("Approved once") && dialogs.maxActive === 1);
			check("concurrent decisions authorize only their exact calls", (await gate(call("fifo-once"), ctx)) === undefined &&
				(await gate(call("fifo-once"), ctx))?.block && (await gate(call("fifo-deny"), ctx))?.reason.includes("user denied") &&
				(await gate(call("fifo-third"), ctx)) === undefined && (await gate(call("fifo-third"), ctx))?.block);

			const queuedRequest = await request("queued-cancel");
			const survivorRequest = await request("cancel-survivor");
			await commands.get("auto").handler("manual", ctx);
			dialogs = deferredDialogs();
			select = dialogs.select;
			const activeAbort = new AbortController();
			const active = gate(call("active-cancel"), { ...ctx, signal: activeAbort.signal });
			const queuedAbort = new AbortController();
			const queued = escalate(queuedRequest, queuedAbort.signal);
			const survivor = escalate(survivorRequest);
			await flushDialogs();
			queuedAbort.abort();
			check("queued cancellation settles before the active dialog", (await queued).content[0].text.includes("cancelled") && dialogs.opened.length === 1);
			activeAbort.abort();
			check("active manual approval cancels through its operation signal", (await active)?.reason.includes("cancelled") && dialogs.opened[0].signal?.aborted === true);
			await flushDialogs();
			check("manual and escalated approvals share one queue", dialogs.opened.length === 2 && dialogs.opened[1].title.includes("cancel-survivor") && dialogs.maxActive === 1);
			check("manual approvals retain their session-wide option and guidance placement",
				JSON.stringify(dialogs.opened[0].choices) === JSON.stringify([
					"Approve once", "Approve (always this exact call this session)", "Deny", "Approve once + edit session guidance…", "Approve once + load guidance preset…",
				]));
			const beforeLateResponse = humans().length;
			dialogs.opened[0].answer("Approve (always this exact call this session)");
			await flushDialogs();
			check("late cancelled responses do not grant approval", humans().length === beforeLateResponse);
			dialogs.opened[1].answer("Approve once");
			await survivor;

			dialogs = deferredDialogs();
			select = dialogs.select;
			const failed = gate(call("dialog-failure"), ctx).catch((error: Error) => error.message);
			const afterFailure = gate(call("after-dialog-failure"), ctx);
			await flushDialogs();
			dialogs.opened[0].fail();
			check("dialog errors propagate", (await failed) === "Dialog failed");
			await flushDialogs();
			dialogs.opened[1].answer("Approve once");
			check("dialog failure does not block later approvals", (await afterFailure) === undefined && dialogs.maxActive === 1);
			const preAborted = new AbortController();
			preAborted.abort();
			check("already-aborted manual requests never open", (await gate(call("pre-aborted"), { ...ctx, signal: preAborted.signal }))?.block && dialogs.opened.length === 2);
			check("headless manual approval remains blocked", (await gate(call("headless-manual"), headless))?.block && dialogs.opened.length === 2);

			for (const boundary of ["session_shutdown", "session_start", "managed_task"]) {
				await commands.get("auto").handler("auto", ctx);
				dialogs = deferredDialogs();
				select = dialogs.select;
				const first = await request(`${boundary}-active`);
				const second = await request(`${boundary}-queued`);
				const pending = [escalate(first), escalate(second)];
				await flushDialogs();
				const beforeReset = humans().length;
				// Resolve the UI before invalidation to exercise the continuation race.
				dialogs.opened[0].answer("Approve once");
				if (boundary === "managed_task") beginTask("auto");
				else await handlers.get(boundary)?.[0]?.({}, ctx);
				const cancelled = await Promise.all(pending);
				check(`${boundary} cancels active and queued approvals without stale grants`,
					cancelled.every((result) => result.content[0].text.includes("cancelled")) && dialogs.opened.length === 1 &&
					dialogs.opened[0].signal?.aborted === true && humans().length === beforeReset);
				if (boundary === "session_shutdown") {
					await handlers.get("session_start")?.[0]?.({}, ctx);
					await commands.get("auto").handler("auto", ctx);
				}
				const fresh = escalate(await request(`${boundary}-fresh`));
				await flushDialogs();
				dialogs.opened[1].answer("Approve once");
				check(`${boundary} permits fresh approvals`, (await fresh).content[0].text.startsWith("Approved once"));
			}
		})());

		// Evaluation logging (opt-in)
		const logFile = join(temp, "auto-approve-logs", "evaluations.jsonl");
		check("no evaluation log is written while disabled", !existsSync(logFile));
		writeFileSync(configFile, JSON.stringify({ imports: ["./auto-approve-base.json"], defaultMode: "auto", logEvaluations: true }));
		resumedEntries = [];
		await handlers.get("session_start")?.[0]?.({}, ctx);
		evaluatorResponse = allowResponse;

		const requestsBeforeLogging = evaluatorRequests.length;
		const loggedCall = { toolName: "bash", input: { command: "logged-allow" } };
		check("logged allow is approved", (await gate(loggedCall, ctx)) === undefined);
		check(
			"cache hit is approved without evaluation",
			(await gate(loggedCall, ctx)) === undefined && evaluatorRequests.length === requestsBeforeLogging + 1,
		);
		const loggedRecords = readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		check(
			"real attempts are logged as schema-conforming records; cache hits are not",
			loggedRecords.length === 1 && isEvalLogRecord(loggedRecords[0]) && loggedRecords[0].status === "accepted" &&
				loggedRecords[0].tool === "bash",
		);
		check("records omit the rendered prompt", !JSON.stringify(loggedRecords).includes("security gate"));
		check(
			"records capture the call, context, and model",
			loggedRecords[0].input.command === "logged-allow" && loggedRecords[0].cwd === "/workspace" &&
				Array.isArray(loggedRecords[0].structuredContext.instructions) &&
				loggedRecords[0].model.provider === "test" && loggedRecords[0].model.model === "small" &&
				loggedRecords[0].guidance === null,
		);

		const installRoots = [join(temp, "skills"), join(temp, "install"), getReadmePath(), getDocsPath(), getExamplesPath(), join(getPackageDir(), "CHANGELOG.md")];
		check(
			"no-preset logs omit install roots without adding preset permissions",
			JSON.stringify(loggedRecords[0].structuredContext) === JSON.stringify({
				writeRoots: [], readRoots: [],
				instructions: [scopeInstruction("/workspace", [], installRoots, homedir())],
			}),
		);
		writeFileSync(configFile, JSON.stringify({
			defaultMode: "auto", logEvaluations: true,
			writeRoots: ["/tmp", getDocsPath(), "../extra-write"],
			readRoots: [...installRoots, "/tmp", "../extra-read"],
		}));
		await handlers.get("session_start")?.[0]?.({}, ctx);
		await gate({ toolName: "bash", input: { command: "logged-extra-roots" } }, ctx);
		const rootRecord = JSON.parse(readFileSync(logFile, "utf8").trim().split("\n").at(-1)!);
		check(
			"logging subtracts exact builtin grants and preserves full instructions",
			JSON.stringify(rootRecord.structuredContext) === JSON.stringify({
				writeRoots: [getDocsPath(), "../extra-write"], readRoots: ["../extra-read"],
				instructions: [scopeInstruction("/workspace", ["/tmp", getDocsPath(), "../extra-write"],
					[...installRoots, ...installRoots, "/tmp", "../extra-read"], homedir())],
			}),
		);

		let mutateGuidance = true;
		onEvaluate = () => {
			if (!mutateGuidance) return;
			mutateGuidance = false;
			pi.events.emit(APPROVAL_GUIDANCE_CHANNEL, {
				request: { action: "set", text: "allow logged commands", expectedRevision: 0 },
				ctx,
				respond: () => {},
			});
		};
		check(
			"call is approved after a mid-flight guidance change retries",
			(await gate({ toolName: "bash", input: { command: "logged-discard" } }, ctx)) === undefined,
		);
		onEvaluate = undefined;
		const loggedAttempts = readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)).slice(-2);
		check(
			"discarded and retried attempts are both logged",
			loggedAttempts.length === 2 && loggedAttempts[0].status === "discarded" && loggedAttempts[1].status === "accepted",
		);
		check(
			"each record keeps its own guidance snapshot",
			loggedAttempts[0].guidance === null && loggedAttempts[1].guidance?.text === "allow logged commands" &&
				loggedAttempts[1].guidance?.revision === 1,
		);

		let classifications = 0;
		const jevCtx = { ...ctx, modelRegistry: {
			...ctx.modelRegistry,
			findOfType: (_type: string, provider: string, id: string) => provider === "typesafe" ? { provider, id } : undefined,
			getProviderAuthStatus: (provider: string) => ({ configured: provider === "typesafe" }),
			classify: async () => {
				classifications++;
				return { stopReason: "stop", answers: { verdict: {
					type: "choice", choice: "review", probabilities: { review: 0.98 }, confidence: 0.99,
				} } };
			},
		} };
		await commands.get("auto").handler("evaluator jev", jevCtx);
		evaluatorResponse = { stopReason: "stop", content: [{ type: "text", text: "Needs human judgment." }] };
		const chatCalls = evaluatorRequests.length;
		const jevDenied = await gate({ toolName: "bash", input: { command: "jev-review" } }, jevCtx);
		check("Jev rejection uses chat explanation", jevDenied?.block === true && jevDenied.reason.includes("Needs human judgment."));
		await gate({ toolName: "bash", input: { command: "jev-review" } }, jevCtx);
		check("cached Jev rejection avoids classifier and chat calls", classifications === 1 && evaluatorRequests.length === chatCalls + 1);
		await commands.get("auto").handler("test jev-review", jevCtx);
		check("auto test explains Jev reviews", notices.at(-1)?.includes("REVIEW\nNeeds human judgment.") === true && classifications === 2);

		let authenticated = ["cloudflare-workers-ai"];
		let modelMissing = false;
		let onClassify: (() => Promise<void>) | undefined;
		const classifierModels: string[] = [];
		const workersCtx = { ...jevCtx, modelRegistry: {
			...jevCtx.modelRegistry,
			findOfType: (_type: string, provider: string, id: string) => modelMissing ? undefined : { provider, id },
			getProviderAuthStatus: (provider: string) => ({ configured: authenticated.includes(provider) }),
			classify: async (model: { provider: string; id: string }) => {
				classifierModels.push(`${model.provider}/${model.id}`);
				if (onClassify) {
					const change = onClassify;
					onClassify = undefined;
					await change();
					return { stopReason: "stop", answers: { verdict: {
						type: "choice", choice: "allow", probabilities: { allow: 0.99 }, confidence: 0.99,
					} } };
				}
				return jevCtx.modelRegistry.classify();
			},
		} };
		const prompts: string[] = [];
		select = async (title, choices) => {
			prompts.push(title);
			return title.startsWith("Evaluator backend") ? "Jev" : choices.find((choice) => choice.startsWith("cloudflare-workers-ai"));
		};
		await commands.get("auto").handler("evaluator", workersCtx);
		const savedWorkers = JSON.parse(readFileSync(configFile, "utf8")).evaluator;
		check("one authenticated Jev provider skips the provider picker and saves its model",
			prompts.length === 1 && savedWorkers.backend === "jev" && savedWorkers.jev.provider === "cloudflare-workers-ai" && savedWorkers.jev.model === "typesafe/jev");
		await commands.get("auto").handler("test workers-review", workersCtx);
		check("auto test classifies through Workers AI", classifierModels.at(-1) === "cloudflare-workers-ai/typesafe/jev" && notices.at(-1)?.includes("REVIEW\nNeeds human judgment.") === true);
		await commands.get("auto").handler("", workersCtx);
		check("status names the configured Jev provider", notices.at(-1)?.includes("jev (cloudflare-workers-ai/typesafe/jev)") === true);

		// Cached verdicts from a different provider cannot authorize this provider's calls.
		resumedEntries = entries.map((entry) => ({ type: "custom", ...entry }));
		await handlers.get("session_start")?.[0]?.({}, workersCtx);
		const beforeRestored = classifications;
		await gate({ toolName: "bash", input: { command: "jev-review" } }, workersCtx);
		check("resume does not restore another Jev provider's verdict", classifications === beforeRestored + 1 && classifierModels.at(-1) === "cloudflare-workers-ai/typesafe/jev");

		authenticated = ["typesafe", "cloudflare-workers-ai"];
		prompts.length = 0;
		await commands.get("auto").handler("evaluator jev", workersCtx);
		check("explicit Jev selection prompts when multiple providers are available", prompts.length === 1 && prompts[0] === "Jev provider:");
		const beforeCancel = readFileSync(configFile, "utf8");
		select = async () => undefined;
		await commands.get("auto").handler("evaluator jev", workersCtx);
		check("cancelling provider selection preserves saved settings", readFileSync(configFile, "utf8") === beforeCancel);
		await commands.get("auto").handler("", workersCtx);
		check("cancelling provider selection preserves runtime settings", notices.at(-1)?.includes("jev (cloudflare-workers-ai/typesafe/jev)") === true);

		authenticated = [];
		await commands.get("auto").handler("evaluator jev", workersCtx);
		check("no authenticated providers leaves settings unchanged and explains setup", readFileSync(configFile, "utf8") === beforeCancel && notices.at(-1)?.includes("no authenticated Jev provider") === true);
		const beforeUnavailable = classifications;
		await commands.get("auto").handler("test missing-auth", workersCtx);
		check("missing Workers AI authentication fails closed with provider guidance", classifications === beforeUnavailable && notices.some((notice) => notice.includes("credentials missing") && notice.includes("/login cloudflare-workers-ai")));
		authenticated = ["cloudflare-workers-ai"];
		modelMissing = true;
		await commands.get("auto").handler("test missing-model", workersCtx);
		check("missing classifier fails closed with a distinct diagnostic", classifications === beforeUnavailable && notices.some((notice) => notice.includes("Jev model cloudflare-workers-ai/typesafe/jev not found")));
		modelMissing = false;
		prompts.length = 0;
		select = async (title) => { prompts.push(title); return undefined; };
		await commands.get("auto").handler("evaluator jev", { ...workersCtx, hasUI: false });
		check("headless selection also skips a sole provider", prompts.length === 0 && notices.at(-1)?.includes("jev (cloudflare-workers-ai/typesafe/jev)") === true);

		authenticated = ["typesafe", "cloudflare-workers-ai"];
		select = async (_title, choices) => choices.find((choice) => choice.startsWith("typesafe"));
		onClassify = async () => { await commands.get("auto").handler("evaluator jev", workersCtx); };
		const beforeSwitch = classifierModels.length;
		const switched = await gate({ toolName: "bash", input: { command: "switch-provider-in-flight" } }, workersCtx);
		check("provider changes discard in-flight allows and retry with the selected provider",
			switched?.block === true && JSON.stringify(classifierModels.slice(beforeSwitch)) === JSON.stringify(["cloudflare-workers-ai/typesafe/jev", "typesafe/jev-latest"]));

		await commands.get("auto").handler("stats", workersCtx);
		check("chat evaluations and Jev explanations do not count as fallbacks", notices.at(-1)?.includes("Jev chat fallbacks: 0") === true);
		let hybridCalls = 0;
		const hybridCtx = { ...workersCtx, modelRegistry: {
			...workersCtx.modelRegistry,
			getAvailable: () => [{ provider: "test", id: "small" }, { provider: "test", id: "alternate" }],
			classify: async () => {
				hybridCalls++;
				return { stopReason: "stop", answers: { verdict: {
					type: "choice", choice: "review", probabilities: { review: 0.55 }, confidence: 0.1,
				} } };
			},
		} };
		evaluatorResponse = allowResponse;
		const beforeHybridChat = evaluatorRequests.length;
		const lowReview = await gate({ toolName: "bash", input: { command: "hybrid-low-review" } }, hybridCtx);
		check("low-confidence review uses the chat verdict without an explanation call",
			lowReview === undefined && hybridCalls === 1 && evaluatorRequests.length === beforeHybridChat + 1);
		const hybridLog = JSON.parse(readFileSync(logFile, "utf8").trim().split("\n").at(-1)!);
		check("hybrid logs record both models and routing",
			isEvalLogRecord(hybridLog) && hybridLog.routing?.fallbackUsed === true &&
			hybridLog.routing?.classifierChoice === "review" && hybridLog.routing?.confidence === 0.1 &&
			hybridLog.routing?.chatModel.id === "small" && hybridLog.model.model === "small");
		await gate({ toolName: "bash", input: { command: "hybrid-low-review" } }, hybridCtx);
		check("hybrid cache reuses the final verdict", hybridCalls === 1 && evaluatorRequests.length === beforeHybridChat + 1);
		await commands.get("auto").handler("stats", hybridCtx);
		check("fallback stats exclude cache hits", notices.at(-1)?.includes("Jev chat fallbacks: 1") === true);
		const fallbackSnapshot = entries.filter((entry) => entry.customType === "auto-approve-stats").at(-1)!;
		resumedEntries = [{ type: "custom", ...fallbackSnapshot }];
		await handlers.get("session_start")?.[0]?.({}, hybridCtx);
		await commands.get("auto").handler("stats", hybridCtx);
		check("fallback stats survive session resume", notices.at(-1)?.includes("Jev chat fallbacks: 1") === true);
		resumedEntries = undefined;

		const noChatCtx = { ...hybridCtx, hasUI: false, modelRegistry: { ...hybridCtx.modelRegistry, getAvailable: () => [] } };
		const noChat = await gate({ toolName: "bash", input: { command: "hybrid-low-review" } }, noChatCtx);
		check("saved Jev mode requires chat authentication even for a cached verdict",
			noChat?.block === true && noChat.reason.includes("requires an authenticated chat model") && hybridCalls === 1);
		authenticated = ["cloudflare-workers-ai"];
		const beforeMissingChat = readFileSync(configFile, "utf8");
		await commands.get("auto").handler("evaluator jev", noChatCtx);
		check("headless Jev selection without chat preserves configuration", readFileSync(configFile, "utf8") === beforeMissingChat);
		authenticated = ["typesafe", "cloudflare-workers-ai"];

		const smallModelFile = join(temp, "extensions", "small-model.json");
		writeFileSync(smallModelFile, JSON.stringify({ provider: "test", model: "alternate" }));
		await gate({ toolName: "bash", input: { command: "hybrid-low-review" } }, hybridCtx);
		check("changing the fallback model invalidates hybrid cache", hybridCalls === 2);
		let changeFallback = true;
		onEvaluate = () => {
			if (!changeFallback) return;
			changeFallback = false;
			writeFileSync(smallModelFile, JSON.stringify({ provider: "test", model: "small" }));
		};
		await gate({ toolName: "bash", input: { command: "hybrid-change-fallback" } }, hybridCtx);
		onEvaluate = undefined;
		check("changing the fallback model discards an in-flight verdict and reevaluates", hybridCalls === 4);
		const racyCtx = { ...hybridCtx, modelRegistry: { ...hybridCtx.modelRegistry, getAvailable: () => {
			writeFileSync(smallModelFile, JSON.stringify({ provider: "test", model: "alternate" }));
			return [{ provider: "test", id: "small" }];
		} } };
		const mismatched = await gate({ toolName: "bash", input: { command: "hybrid-change-fallback" } }, racyCtx);
		check("resolved and saved fallback identities must agree before cache reuse",
			mismatched?.block === true && mismatched.reason.includes("selection changed or could not be saved") && hybridCalls === 4);
		const { jevChatFallbacks: _fallbacks, ...legacyStats } = fallbackSnapshot.data as Record<string, number>;
		resumedEntries = [{ type: "custom", customType: "auto-approve-stats", data: legacyStats }];
		await handlers.get("session_start")?.[0]?.({}, ctx);
		await commands.get("auto").handler("stats", ctx);
		check("legacy stats preserve counters and default fallbacks to zero",
			notices.at(-1)?.includes(`evaluator allows: ${legacyStats.evaluatorAllows}`) === true &&
			notices.at(-1)?.includes("Jev chat fallbacks: 0") === true);

		// Background usage reporting through the tool_call gate.
		writeFileSync(smallModelFile, JSON.stringify({ provider: "test", model: "small" }));
		writeFileSync(configFile, JSON.stringify({ defaultMode: "auto",
			evaluator: { backend: "chat", memoize: true, reasoningEffort: "low", timeoutMs: 1000 } }));
		resumedEntries = [];
		evaluatorResponse = allowResponse;
		onEvaluate = undefined;
		usageRecords.length = 0;
		await handlers.get("session_start")?.[0]?.({}, ctx);

		const usageCall = { toolName: "bash", input: { command: "usage-miss" } };
		check("a real evaluation reports usage once with response attribution",
			(await gate(usageCall, ctx)) === undefined && usageRecords.length === 1 &&
			usageRecords[0]?.kind === "auto-approve" && usageRecords[0]?.provider === "test" &&
			usageRecords[0]?.model === "small-physical" && usageRecords[0]?.usage === allowUsage &&
			usageRecords[0]?.note === "auto-approve chat evaluator");
		check("a verdict-cache hit reports nothing",
			(await gate(usageCall, ctx)) === undefined && usageRecords.length === 1);

		resumedEntries = entries
			.filter((entry) => entry.customType === "auto-approve-evaluation")
			.map((entry) => ({ type: "custom", ...entry }));
		await handlers.get("session_start")?.[0]?.({}, ctx);
		check("a restored verdict-cache hit reports nothing",
			(await gate(usageCall, ctx)) === undefined && usageRecords.length === 1);
		resumedEntries = undefined;

		await commands.get("auto").handler("test usage-probe", ctx);
		check("`/auto test` reports usage",
			usageRecords.length === 2 && (notices.at(-1) ?? "").startsWith("Evaluator verdict (bash): ALLOW"));

		writeFileSync(configFile, JSON.stringify({ defaultMode: "auto",
			evaluator: { backend: "chat", memoize: false, reasoningEffort: "low", timeoutMs: 1000 } }));
		resumedEntries = [];
		await handlers.get("session_start")?.[0]?.({}, ctx);
		const beforeUncached = usageRecords.length;
		await gate(usageCall, ctx);
		await gate(usageCall, ctx);
		check("memoization-disabled calls each report usage", usageRecords.length === beforeUncached + 2);

		writeFileSync(configFile, JSON.stringify({ defaultMode: "auto",
			evaluator: { backend: "chat", memoize: true, reasoningEffort: "low", timeoutMs: 1000 } }));
		resumedEntries = [];
		await handlers.get("session_start")?.[0]?.({}, ctx);
		const beforeDiscard = usageRecords.length;
		const originalStreamSimple = ctx.modelRegistry.streamSimple;
		let deferFirst = true;
		let markStarted: () => void = () => {};
		let resolveDeferred: (value: unknown) => void = () => {};
		ctx.modelRegistry.streamSimple = ((...args: Parameters<typeof originalStreamSimple>) => {
			const stream = originalStreamSimple(...args);
			if (!deferFirst) return stream;
			deferFirst = false;
			return { result: () => new Promise((resolve) => {
				resolveDeferred = resolve;
				markStarted();
			}) };
		}) as unknown as typeof originalStreamSimple;
		const started = new Promise<void>((resolve) => { markStarted = resolve; });
		const pending = gate({ toolName: "bash", input: { command: "usage-discard" } }, ctx);
		await started;
		let guidanceSet: Promise<unknown> | undefined;
		pi.events.emit(APPROVAL_GUIDANCE_CHANNEL, {
			request: { action: "set", text: "allow usage commands", expectedRevision: 0 },
			ctx,
			respond: (value: Promise<unknown>) => { guidanceSet = value; },
		});
		if (!guidanceSet) throw new Error("guidance set was not captured");
		await guidanceSet;
		resolveDeferred(evaluatorResponse);
		const retried = await pending;
		ctx.modelRegistry.streamSimple = originalStreamSimple;
		check("discarded and retried attempts each report usage",
			retried === undefined && usageRecords.length === beforeDiscard + 2);

		resumedEntries = [];
		await handlers.get("session_start")?.[0]?.({}, ctx);
		const beforeFence = usageRecords.length;
		let fenceStarted: () => void = () => {};
		let resolveFenced: (value: unknown) => void = () => {};
		ctx.modelRegistry.streamSimple = (() => ({
			result: () => new Promise((resolve) => {
				resolveFenced = resolve;
				fenceStarted();
			}),
		})) as unknown as typeof originalStreamSimple;
		const fenceStartedPromise = new Promise<void>((resolve) => { fenceStarted = resolve; });
		const fenced = gate({ toolName: "bash", input: { command: "usage-fenced" } }, ctx);
		await fenceStartedPromise;
		await handlers.get("session_before_tree")?.[0]?.({}, ctx);
		resolveFenced(evaluatorResponse);
		await fenced;
		ctx.modelRegistry.streamSimple = originalStreamSimple;
		check("navigation start fences in-flight evaluator usage", usageRecords.length === beforeFence);
		await handlers.get("session_tree")?.[0]?.({}, ctx);
		await gate({ toolName: "bash", input: { command: "usage-after-tree" } }, ctx);
		check("committed navigation opens a new usage generation", usageRecords.length === beforeFence + 1);

		const beforeVeto = usageRecords.length;
		let vetoStarted: () => void = () => {};
		let resolveVeto: (value: unknown) => void = () => {};
		ctx.modelRegistry.streamSimple = (() => ({
			result: () => new Promise((resolve) => {
				resolveVeto = resolve;
				vetoStarted();
			}),
		})) as unknown as typeof originalStreamSimple;
		const vetoStartedPromise = new Promise<void>((resolve) => { vetoStarted = resolve; });
		const vetoed = gate({ toolName: "bash", input: { command: "usage-veto" } }, ctx);
		await vetoStartedPromise;
		await handlers.get("session_before_tree")?.[0]?.({}, ctx);
		await handlers.get("turn_start")?.[0]?.({}, ctx);
		resolveVeto(evaluatorResponse);
		await vetoed;
		ctx.modelRegistry.streamSimple = originalStreamSimple;
		check("veto recovery keeps old evaluator usage fenced", usageRecords.length === beforeVeto);
		await gate({ toolName: "bash", input: { command: "usage-after-veto" } }, ctx);
		check("fresh turn after veto opens a new usage generation", usageRecords.length === beforeVeto + 1);
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		if (previousSubagentToken === undefined) delete process.env[SUBAGENT_TOKEN_ENV];
		else process.env[SUBAGENT_TOKEN_ENV] = previousSubagentToken;
		rmSync(temp, { recursive: true, force: true });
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
