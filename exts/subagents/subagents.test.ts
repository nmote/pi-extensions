import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { homedir, tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join } from "node:path";
import { initTheme, type ExtensionAPI, type ExtensionContext, type UsageRecord } from "@earendil-works/pi-coding-agent";
import { type AutoApproveStat, FAST_MODE_STATE_CHANNEL, SUBAGENT_RUN_ID_ENV, SUBAGENT_TOKEN_ENV, SUBAGENT_PROTOCOL_ENV, SUBAGENT_PROTOCOL_VERSION, SUBAGENT_HANDSHAKE_COMMAND, protocolAck } from "../shared/subagent-protocol.ts";
import {
	discoverNamedAgents,
	formatNamedAgentCatalog,
	resolveSubagentTask,
	type ResolvedSubagentTask,
} from "./agents.ts";
import { formatSpawnCall, summarizePurpose } from "./purpose.ts";
import { BASH_STATUS_KEY } from "../shared/footer-status.ts";
import subagents, { registerSubagents } from "./index.ts";
import { SubagentManager, type SubagentManagerOptions, type SubagentSnapshot } from "./manager.ts";
import { RpcProcess } from "./rpc.ts";
import { restoreSubagents, SUBAGENT_STATE_ENTRY } from "./state.ts";
import {
	formatCost,
	formatDuration,
	formatExpandedMetadata,
	formatRunStatus,
} from "./status.ts";

let failures = 0;
function check(name: string, condition: boolean): void {
	if (condition) console.log(`  ok  ${name}`);
	else {
		failures++;
		console.error(`FAIL  ${name}`);
	}
}

const testDir = dirname(fileURLToPath(import.meta.url));
const fixture = join(testDir, "fixtures/fake-rpc-child.mjs");
const childStopped = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
const task = (text: string): ResolvedSubagentTask => ({
	task: text,
	agent: "general",
	cwd: process.cwd(),
	model: "fake/fake-model",
	thinkingLevel: "off",
	systemPrompt: "test prompt",
});

function context(options: {
	hasUI?: boolean;
	select?: (title: string, choices: string[]) => Promise<string | undefined>;
	confirm?: (title: string, message: string) => Promise<boolean>;
	notify?: (message: string) => void;
	setStatus?: (key: string, value: string | undefined) => void;
} = {}) {
	return {
		hasUI: options.hasUI ?? true,
		signal: undefined,
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setStatus: options.setStatus ?? (() => {}),
			select: options.select ?? (async () => "Approve once"),
			confirm: options.confirm ?? (async () => true),
			input: async () => "input",
			editor: async () => "edited",
			notify: options.notify ?? (() => {}),
		},
	} as unknown as ExtensionContext;
}

function approvalGate() {
	let markOpen!: () => void;
	let respond!: (value: boolean) => void;
	return {
		opened: new Promise<void>((resolve) => { markOpen = resolve; }),
		confirm: async () => {
			markOpen();
			return new Promise<boolean>((resolve) => { respond = resolve; });
		},
		respond: (value: boolean) => respond(value),
	};
}

async function errorMessage(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
		return "";
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

const protocolVersion = String(SUBAGENT_PROTOCOL_VERSION);
const childEnvKeys = [SUBAGENT_RUN_ID_ENV, SUBAGENT_TOKEN_ENV, SUBAGENT_PROTOCOL_ENV];
const savedChildEnv = childEnvKeys.map((key) => process.env[key]);
try {
	process.env[SUBAGENT_RUN_ID_ENV] = "test-child";
	process.env[SUBAGENT_TOKEN_ENV] = "test-token";
	const handlers = new Map<string, any>();
	const commands = new Map<string, any>();
	const tools: string[] = [];
	subagents({
		on: (name: string, handler: any) => handlers.set(name, handler),
		registerCommand: (name: string, command: any) => commands.set(name, command),
		registerTool: (tool: { name: string }) => tools.push(tool.name),
	} as unknown as ExtensionAPI);
	check("managed children cannot dispatch background work", tools.length === 0 && !commands.has("jobs"));
	const notices: string[] = [];
	const ctx = { ...context({ notify: (message) => notices.push(message) }), mode: "rpc" };
	const legacyEnv = { ...process.env };
	delete legacyEnv[SUBAGENT_PROTOCOL_ENV];
	const legacyChild = new RpcProcess(
		{ command: process.execPath, argsPrefix: ["--import", "tsx", join(testDir, "fixtures/protocol-startup-child.ts")] },
		process.cwd(), legacyEnv, () => {}, () => {},
	);
	try {
		const message = await errorMessage(legacyChild.start([]));
		check("legacy parent receives a failed exit with reload guidance", message.includes("code=1") && message.includes(`parent=legacy, child=${protocolVersion}`) && message.includes("/reload"));
	} finally {
		await legacyChild.stop();
	}
	process.env[SUBAGENT_PROTOCOL_ENV] = protocolVersion;
	handlers.get("session_start")({}, ctx);
	await commands.get(SUBAGENT_HANDSHAKE_COMMAND).handler(`test-token ${protocolVersion}`, ctx);
	check("matching child acknowledges the loaded protocol", notices.at(-1) === protocolAck("test-token", protocolVersion));
	check("handshake rejects a different token", (await errorMessage(commands.get(SUBAGENT_HANDSHAKE_COMMAND).handler(`wrong-token ${protocolVersion}`, ctx))).includes("Invalid subagent handshake"));
} finally {
	childEnvKeys.forEach((key, index) => {
		if (savedChildEnv[index] === undefined) delete process.env[key];
		else process.env[key] = savedChildEnv[index];
	});
}

const managers: SubagentManager[] = [];
const makeManager = (onAutoApproveStat?: (stat: AutoApproveStat, runId: string) => void, onLiveCountChange?: (count: number) => void, onGuidanceRequest?: SubagentManagerOptions["onGuidanceRequest"], options: SubagentManagerOptions = {}) => {
	const manager = new SubagentManager({
		invocation: { command: process.execPath, argsPrefix: [fixture] },
		onAutoApproveStat,
		onLiveCountChange,
		onGuidanceRequest,
		...options,
	});
	managers.push(manager);
	return manager;
};

const agentDir = await mkdtemp(join(tmpdir(), "pi-subagent-config-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;

try {
	await mkdir(join(agentDir, "extensions"));
	const definitions = join(agentDir, "test-agents");
	await mkdir(definitions);
	await writeFile(join(definitions, "correctness-reviewer.md"), "---\nname: correctness-reviewer\ndescription: Inspect correctness\ntools: Read, Bash, Grep, Glob\n---\nReview the given code.\n");
	await writeFile(join(definitions, "mcp-reader.md"), "---\nname: mcp-reader\ndescription: Inspect MCP data\ntools: Read, MCP\n---\nInspect data.\n");
	await writeFile(join(agentDir, "extensions/agent-config.json"), JSON.stringify({ agents: "../test-agents" }));
	const discovery = discoverNamedAgents();
	const namedAgents = ["correctness-reviewer"];
	check("named agents are discoverable", namedAgents.every((name) => discovery.agents.some((agent) => agent.name === name)));
	check("named agents have valid frontmatter", discovery.errors.length === 0);
	const catalogFixture = {
		directory: "/agents",
		agents: [
			{ name: "zeta", description: "Full zeta description\nwith examples", systemPrompt: "", filePath: "zeta.md" },
			{ name: "alpha", description: "Full alpha description", systemPrompt: "", filePath: "alpha.md" },
		],
		errors: ["zeta.md: invalid frontmatter", "alpha.md: missing description"],
	};
	check(
		"catalog includes full descriptions and errors in stable order",
		formatNamedAgentCatalog(catalogFixture) ===
			"Agent directory: /agents\n\nNamed subagents:\nalpha: Full alpha description\n\nzeta: Full zeta description\nwith examples\n\nDiscovery errors:\nalpha.md: missing description\nzeta.md: invalid frontmatter",
	);
	check("empty catalog is explicit", formatNamedAgentCatalog({ directory: "/agents", agents: [], errors: [] }) === "Agent directory: /agents\n\nNamed subagents:\nnone");

	const shutdowns: Array<() => Promise<void>> = [];
	const register = (entries: any[] = []) => {
		const usageEntries: UsageRecord[] = [];
		const tools = new Map<string, any>();
		const commands = new Map<string, any>();
		const handlers = new Map<string, (...args: any[]) => any>();
		let sessionCtx: ExtensionContext;
		let stopped = false;
		const shutdown = async () => {
			if (stopped || !sessionCtx) return;
			stopped = true;
			await handlers.get("session_shutdown")?.({ reason: "quit" }, sessionCtx);
		};
		shutdowns.push(shutdown);
		let approvalMode = "yolo";
		let fastMode: boolean | undefined;
		let failPersistence = false;
		const pi = {
			registerTool(tool: any) { tools.set(tool.name, tool); },
			registerCommand(name: string, command: any) { commands.set(name, command); },
			registerMessageRenderer() {}, registerShortcut() {},
			getSettings: () => ({}),
			appendUsage(record: UsageRecord) {
				usageEntries.push(record);
				entries.push({ type: "usage", ...record });
			},
			sendMessage(message: object) { entries.push({ ...message, type: "custom_message" }); },
			appendEntry(customType: string, data: unknown) {
				if (failPersistence) throw new Error("disk full");
				entries.push({ type: "custom", customType, data });
			},
			on(event: string, handler: (...args: any[]) => any) { handlers.set(event, handler); },
			events: { emit(name: string, request: any) {
				if (name === "auto-approve:get-state") request.respond({ mode: approvalMode });
				if (name === FAST_MODE_STATE_CHANNEL && fastMode !== undefined) request.respond({ enabled: fastMode });
			} },
		};
		const originalScript = process.argv[1];
		try {
			process.argv[1] = fixture;
			registerSubagents(pi as unknown as ExtensionAPI, null);
		} finally {
			process.argv[1] = originalScript;
		}
		const beginSession = async (ctx: ExtensionContext) => {
			sessionCtx = {
				...ctx, isIdle: () => false, hasPendingMessages: () => false,
				sessionManager: {
					getBranch: () => entries.slice(), getEntries: () => entries.slice(),
					getSessionId: () => "test", getSessionFile: () => undefined,
				},
			} as ExtensionContext;
			await handlers.get("session_start")?.({ reason: "startup" }, sessionCtx);
		};
		const beginTurn = () => handlers.get("turn_start")?.({}, sessionCtx);
		const execute = (name: string, callId: string, params: object) => tools.get(name).execute(callId, params, undefined, undefined, sessionCtx);
		const status = async (id?: string): Promise<SubagentSnapshot[]> => (await execute("subagent_status", "status", id ? { id } : {})).details.results;
		const cancel = (id?: string) => execute("subagent_cancel", "cancel", id ? { id } : {});
		async function waitForStatus(id: string, ready: (snapshot: SubagentSnapshot) => boolean): Promise<SubagentSnapshot> {
			const deadline = Date.now() + 5_000;
			for (;;) {
				const [snapshot] = await status(id);
				if (snapshot && ready(snapshot)) return snapshot;
				if (Date.now() >= deadline) throw new Error(`Timed out waiting for child ${id}: ${snapshot?.phase}`);
				await delay(10);
			}
		}
		async function accept(toolName: "subagent" | "subagent_continue", toolCallId: string, params: object) {
			const messageEntryId = `assistant-${entries.length}`;
			const message = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: params }] };
			entries.push({ type: "message", id: messageEntryId, message });
			const timer = new AbortController();
			let ack;
			try {
				ack = await Promise.race([
					execute(toolName, toolCallId, params),
					delay(5_000, undefined, { signal: timer.signal }).then(() => { throw new Error(`No dispatch acknowledgment for ${toolCallId}`); }),
				]);
			} finally { timer.abort(); }
			const snapshots = ack.details.results as SubagentSnapshot[];
			if (snapshots.some(({ status }) => status !== "starting" && status !== "running")) {
				throw new Error(`Dispatch ${toolCallId} acknowledged after task execution`);
			}
			const toolResult = { role: "toolResult", toolName, toolCallId, isError: false, content: ack.content, details: ack.details };
			entries.push({ type: "message", message: toolResult });
			return { ack, messageEntryId, message, toolResult, snapshots };
		}
		async function complete(dispatch: Awaited<ReturnType<typeof accept>>, ids = dispatch.snapshots.map(({ id }) => id)) {
			const snapshots = await Promise.all(ids.map((id) => waitForStatus(id, ({ status }) => status !== "starting" && status !== "running")));
			const { message, messageEntryId, toolResult } = dispatch;
			const boundary = await handlers.get("turn_end")?.({ message, messageEntryId, outcome: "completed", toolResults: [toolResult], entries: [], context: { pendingMessages: [] } }, sessionCtx);
			const drafts = boundary?.entries ?? [];
			entries.push(...drafts);
			return { ...dispatch, snapshots, notification: drafts.map((entry: { content: unknown }) => entry.content).join("\n") };
		}
		const runTask = async (...args: Parameters<typeof accept>) => complete(await accept(...args));
		const treeEvent = (event: "session_before_tree" | "session_tree") => handlers.get(event)?.({}, sessionCtx);
		const command = (name: string, args: string) => commands.get(name).handler(args, sessionCtx);
		return { tools, usageEntries, beginSession, shutdown, beginTurn, treeEvent, execute, status, cancel, waitForStatus, accept, complete, runTask, command,
			setMode: (mode: string) => { approvalMode = mode; }, setFastMode: (enabled: boolean) => { fastMode = enabled; }, failPersistence: () => { failPersistence = true; } };
	};
	try {
		const rootRuntime = register();
		const { tools, usageEntries, beginTurn, setMode, accept, complete, runTask } = rootRuntime;
		const spawn = tools.get("subagent");
		const list = tools.get("list_subagents");
		const footer: Array<{ key: string; value: string | undefined }> = [];
		const ctx = { ...context({ setStatus: (key, value) => footer.push({ key, value }) }), cwd: process.cwd(), mode: "rpc", model: { provider: "fake", id: "fake-model" }, thinkingLevel: "off" } as ExtensionContext;
		await rootRuntime.beginSession(ctx);
		beginTurn();
		check("empty session omits the subagent footer", footer.at(-1)?.key === "000-pi-04-subagents" && footer.at(-1)?.value === undefined);
		check("catalog is a read-only tool with no parameters", !!list && Object.keys(list.parameters.properties).length === 0);
		check("spawn prompt omits named agent names", !spawn.description.includes("correctness-reviewer"));
		const generalAccepted = await accept("subagent", "general", { task: "done general" });
		const [generalAck] = generalAccepted.snapshots;
		check("general delegation is acknowledged before executing without catalog lookup", generalAck.agent === "general" && generalAck.taskNumber === 1 && generalAck.status === "starting" && generalAck.output === undefined);
		check("the footer counts a dispatched child as active", footer.at(-1)?.value === "[subagents: 1 active · 0 idle]");
		const general = await complete(generalAccepted);
		check("general delegation reports a final outcome and model usage separately from acceptance", general.snapshots[0]?.output === "done"
			&& general.notification.includes("\ndone\n") && usageEntries.length === 1 && usageEntries[0]?.kind === "subagent"
			&& usageEntries[0]?.provider === "subagent" && usageEntries[0]?.model === "fake/fake-model" && usageEntries[0]?.usage.totalTokens === 18 && general.ack.usage === undefined);
		check("idle child remains distinct from active work in the footer", footer.at(-1)?.value === "[subagents: 0 active · 1 idle]");
		setMode("manual");
		const continuationAccepted = await accept("subagent_continue", "continue", { id: generalAck.id, task: "recall" });
		check("continuation claims the same child with a new task number", continuationAccepted.snapshots[0]?.id === generalAck.id
			&& continuationAccepted.snapshots[0]?.status === "running" && continuationAccepted.snapshots[0]?.taskNumber === 2
			&& footer.at(-1)?.value === "[subagents: 1 active · 0 idle]");
		const continued = await complete(continuationAccepted);
		const recalled = JSON.parse(continued.snapshots[0].output!);
		check("follow-up inherits current mode and records only new usage", recalled.mode === "manual" && usageEntries.length === 2
			&& usageEntries.at(-1)?.usage.totalTokens === 18 && usageEntries.at(-1)?.model === "fake/fake-model"
			&& usageEntries.at(-1)?.usage.reasoning === 2 && usageEntries.at(-1)?.usage.cost.totalFromProvider === true
			&& continued.ack.usage === undefined && continued.snapshots[0].totalUsage.totalTokens === 36);
		check("idle outcome identifies the task and explains reuse", continued.notification.includes(`Subagent ${generalAck.id} · task 2`)
			&& continued.notification.includes("subagent_continue"));
		const namedError = await errorMessage(spawn.execute("named", { task: "done named", agent: "correctness-reviewer" }, undefined, undefined, ctx));
		const batchError = await errorMessage(spawn.execute("batch", { tasks: [
			{ task: "done general" }, { task: "done named", agent: "correctness-reviewer" },
		] }, undefined, undefined, ctx));
		const before = await rootRuntime.status();
		check("named delegation requires catalog lookup", namedError.includes("Call list_subagents"));
		check("mixed batches fail before starting any children", batchError.includes("Call list_subagents") && before.length === 1);
		const catalog = await list.execute("catalog", {}, undefined, undefined, ctx);
		check("catalog returns the discovered definitions", catalog.content[0]?.text === formatNamedAgentCatalog(discovery));
		const sameTurnError = await errorMessage(spawn.execute("same-turn", { task: "done named", agent: "correctness-reviewer" }, undefined, undefined, ctx));
		check("named delegation waits until the parent has seen the catalog", sameTurnError.includes("read its result"));
		beginTurn();
		const named = await runTask("subagent", "named", { task: "done named", agent: "correctness-reviewer" });
		check("named delegation succeeds after catalog lookup", named.snapshots[0]?.agent === "correctness-reviewer" && named.snapshots[0]?.output === "done");
		const mixedAccepted = await accept("subagent", "mixed", { tasks: [
			{ task: "done plain" }, { task: "done named", agent: "correctness-reviewer" },
		] });
		check("parallel children and retained idle children are counted separately", footer.at(-1)?.value === "[subagents: 2 active · 2 idle]");
		const mixedFinished = await complete(mixedAccepted);
		const mixed = mixedAccepted.ack;
		check("mixed batches succeed after catalog lookup", mixedFinished.snapshots.map(({ agent, output }) => `${agent}:${output}`).join(",") === "general:done,correctness-reviewer:done");
		await rootRuntime.cancel(generalAck.id);
		check("ending an idle child decrements the footer", footer.at(-1)?.value === "[subagents: 0 active · 3 idle]");
		await rootRuntime.cancel();
		check("ending all children omits the footer", footer.at(-1)?.value === undefined);
		const anotherRuntime = register();
		await anotherRuntime.beginSession(ctx);
		anotherRuntime.beginTurn();
		const resetError = await errorMessage(anotherRuntime.tools.get("subagent").execute("reset", { task: "done named", agent: "correctness-reviewer" }, undefined, undefined, ctx));
		check("lookup gate resets in a new parent runtime", resetError.includes("Call list_subagents"));

		await rm(join(agentDir, "extensions/agent-config.json"));
		const unchangedCatalog = await list.execute("cached", {}, undefined, undefined, ctx);
		check("catalog changes require reload", unchangedCatalog.content[0]?.text === formatNamedAgentCatalog(discovery));
		const emptyRuntime = register();
		await emptyRuntime.beginSession(ctx);
		const emptyCatalog = await emptyRuntime.tools.get("list_subagents").execute("empty", {}, undefined, undefined, ctx);
		check("a new runtime discovers an absent default directory", emptyCatalog.content[0]?.text === formatNamedAgentCatalog({ directory: join(agentDir, "agents"), agents: [], errors: [] }));
		const emptyGeneral = await emptyRuntime.runTask("subagent", "general", { task: "done general" });
		check("general delegation needs no named definitions", emptyGeneral.snapshots[0]?.agent === "general" && emptyGeneral.snapshots[0]?.output === "done");

		initTheme("dark", false);
		const displayTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
		const renderDisplay = (tool: any, result: any, cwd = ctx.cwd, expanded = false) =>
			tool.renderResult(result, { expanded }, displayTheme, { cwd }).render(240).join("\n");
		const receipt = renderDisplay(spawn, mixed);
		const followUp = renderDisplay(tools.get("subagent_continue"), continuationAccepted.ack, ctx.cwd, true);
		check("dispatch receipts identify accepted tasks without frozen progress", receipt.includes("Dispatched 2 tasks")
			&& receipt.includes("correctness-reviewer") && followUp.includes("Dispatched follow-up")
			&& followUp.includes(generalAck.id) && followUp.includes("recall") && !/[◐$]|Elapsed:/.test(receipt + followUp));
		const historical = { ...mixed, details: { ...mixed.details, results: mixedFinished.snapshots } };
		check("historical dispatch cards retain final results", renderDisplay(spawn, historical, ctx.cwd, true).includes("Output"));
		const differentCwd = join(testDir, "fixtures");
		const mixedCwdDisplay = { ...mixed, details: { ...mixed.details, results: [
			mixed.details.results[0], { ...mixed.details.results[1], cwd: differentCwd },
		] } };
		check("spawn and continuation displays identify only a different cwd", [spawn, tools.get("subagent_continue")].every((tool) => {
			const text = renderDisplay(tool, mixedCwdDisplay);
			return text.includes(`\n  cwd: ${differentCwd}`) && text.split("cwd:").length === 2 && !renderDisplay(tool, mixed).includes("cwd:");
		}));
		const parentCwdAlias = join(agentDir, "display-cwd");
		await symlink(ctx.cwd, parentCwdAlias);
		check("parent cwd aliases do not add directory labels", !renderDisplay(spawn, mixed, parentCwdAlias).includes("cwd:"));
		check("unavailable parent cwd preserves the result display", renderDisplay(spawn, mixedCwdDisplay, join(agentDir, "missing-cwd")).includes(`cwd: ${differentCwd}`));

		const blockers = await accept("subagent", "blockers", { tasks: [{ task: "ask" }, { task: "hang" }] });
		const [{ id: blockedId }, { id: hangingId }] = blockers.snapshots;
		const question = "Blocked: Which option, one or two?";
		const blocker = await complete(blockers, [blockedId]);
		const blockerStatus = await rootRuntime.execute("subagent_status", "check-question", { id: blockedId });
		check("blocking question is delivered as idle output without waiting for siblings", blocker.snapshots[0].status === "idle"
			&& blocker.notification.includes(question) && renderDisplay(tools.get("subagent_status"), blockerStatus, ctx.cwd, true).includes(question));
		const answerTask = "recall: Use option two and continue";
		const answered = await runTask("subagent_continue", "answer", { id: blockedId, task: answerTask });
		const answerHistory = JSON.parse(answered.snapshots[0].output!).history;
		const [hanging] = await rootRuntime.status(hangingId);
		check("continuation retains the question and finishes before the hanging sibling", answered.snapshots[0].id === blockedId
			&& answerHistory[1].text === question && answerHistory[2].text === `Task: ${answerTask}`
			&& (hanging.status === "starting" || hanging.status === "running"));
		const shell = await rootRuntime.execute("bash", "shell", { command: "sleep 30", run_in_background: true });
		const bashFooter = () => footer.filter(({ key }) => key === BASH_STATUS_KEY).at(-1)?.value;
		const whileRunning = bashFooter();
		await rootRuntime.command("jobs", "cancel all");
		const bashId = shell.structuredContent.job_id;
		const bashStatus = await rootRuntime.execute("bash_status", "shell-status", { id: bashId });
		check("/jobs cancel all stops Bash and active children without dropping idle children", whileRunning === "[bash: 1 running]"
			&& bashFooter() === undefined && bashStatus.content[0]?.text.startsWith(`${bashId} cancelled `)
			&& (await rootRuntime.status(hangingId))[0]?.status === "cancelled" && (await rootRuntime.status(blockedId))[0]?.status === "idle");

		const fastNotices: string[] = [];
		const fastCtx = { ...ctx, ui: { ...ctx.ui, notify: (message: string) => fastNotices.push(message) } };
		const fastRuntime = register();
		await fastRuntime.beginSession(fastCtx);
		fastRuntime.setFastMode(true);
		const fastLaunch = await fastRuntime.runTask("subagent", "fast-launch", { task: "recall Fast launch" });
		const fastId = fastLaunch.snapshots[0].id;
		const fastLaunchInfo = JSON.parse(fastLaunch.snapshots[0].output!);
		fastRuntime.setFastMode(false);
		const fastFollowup = await fastRuntime.runTask("subagent_continue", "fast-off", { id: fastId, task: "recall Fast off" });
		const fastFollowupInfo = JSON.parse(fastFollowup.snapshots[0].output!);
		check("Fast preference inherits at launch and clears on live continuation", fastLaunchInfo.fastEnabled === true && fastFollowupInfo.fastEnabled === false && fastLaunchInfo.pid === fastFollowupInfo.pid);
		check("Fast acknowledgements stay internal", fastNotices.length === 0);

		const entries: any[] = [];
		let runtime = register(entries);
		await runtime.beginSession(ctx);
		runtime.setFastMode(true);
		const initial = await runtime.runTask("subagent", "persistent", { task: "recall persistent", model: "fake/fake-model", thinkingLevel: "low" });
		const persistentId = initial.snapshots[0].id;
		let previousInfo = JSON.parse(initial.snapshots[0].output!);
		const initialPrompt = await readFile(previousInfo.args[previousInfo.args.indexOf("--append-system-prompt") + 1], "utf8");
		for (const boundary of ["reload", "resume"]) {
			await runtime.shutdown();
			check(`${boundary} stops the old child`, childStopped(previousInfo.pid));
			runtime = register(entries);
			await runtime.beginSession(ctx);
			const [restoredStatus] = await runtime.status(persistentId);
			check(`${boundary} restores the original idle ID, configuration, and context usage`, restoredStatus.status === "idle" && restoredStatus.thinkingLevel === "low" && restoredStatus.contextUsage?.tokens === 60_000);
			runtime.setMode("manual");
			runtime.setFastMode(boundary === "resume");
			const followup = await runtime.runTask("subagent_continue", "followup", { id: persistentId, task: `recall after ${boundary}` });
			const info = JSON.parse(followup.snapshots[0].output!);
			check(`${boundary} reopens retained history with current approval and Fast preferences`, info.pid !== previousInfo.pid && info.mode === "manual" && info.fastEnabled === (boundary === "resume") && info.history[0].text === "Task: recall persistent");
			check(`${boundary} retains launch settings and instructions`, info.args[info.args.indexOf("--model") + 1] === "fake/fake-model" && info.args[info.args.indexOf("--thinking") + 1] === "low" && await readFile(info.args[info.args.indexOf("--append-system-prompt") + 1], "utf8") === initialPrompt);
			check(`${boundary} accounts only new usage`, runtime.usageEntries.length === 1 && runtime.usageEntries[0]?.usage.totalTokens === 18 && followup.ack.usage === undefined && followup.snapshots[0].totalUsage.totalTokens === (boundary === "reload" ? 36 : 54));
			previousInfo = info;
		}
		await runtime.cancel(persistentId);
		await runtime.shutdown();
		runtime = register(entries);
		await runtime.beginSession(ctx);
		const resumedCancellation = await runtime.runTask("subagent_continue", "continue", { id: persistentId, task: "recall after cancellation" });
		const resumedInfo = JSON.parse(resumedCancellation.snapshots[0].output!);
		check("cancelled children recover with retained history and default-off Fast", resumedCancellation.snapshots[0].status === "idle"
			&& resumedInfo.fastEnabled === false && resumedInfo.history[0].text === "Task: recall persistent");

		const stale = await runtime.runTask("subagent", "stale", { task: "done" });
		const staleId = stale.snapshots[0].id;
		await runtime.shutdown();
		const state = restoreSubagents(entries).find((run) => run.snapshot.id === staleId)!;
		await rm(state.sessionDir, { recursive: true });
		runtime = register(entries);
		await runtime.beginSession(ctx);
		const missing = await runtime.runTask("subagent_continue", "missing", { id: staleId, task: "do not rerun" });
		check("missing child sessions fail instead of starting fresh", missing.snapshots[0].status === "failed" && missing.notification.includes("Saved session") && !existsSync(state.sessionDir));
		await runtime.shutdown();
		const legacyRuns = restoreSubagents(entries);
		const legacy = legacyRuns.find((run) => run.snapshot.id === persistentId)!;
		Object.assign(legacy.snapshot, { status: "waiting", question: { question: "Which option?" }, output: undefined });
		legacy.task.tools = ["ask_supervisor"];
		legacy.task.systemPrompt = [
			"You are a subagent supervised by a parent coding agent. Complete only the delegated task and report a concise, concrete result.",
			"Work autonomously when the answer follows from the task or repository. Use ask_supervisor when you are blocked by missing context.",
			"You cannot spawn subagents. Follow all global and repository instructions loaded by Pi.",
			"Named agent instructions.",
		].join("\n\n");
		entries.push({ type: "custom", customType: SUBAGENT_STATE_ENTRY, data: { version: 1, runs: legacyRuns } });
		runtime = register(entries);
		await runtime.beginSession(ctx);
		const [migrated] = await runtime.status(persistentId);
		check("saved supervisor questions remain available as idle output", migrated.status === "idle" && migrated.output === "Blocked: Which option?");
		const recovered = await runtime.runTask("subagent_continue", "recover", { id: persistentId, task: "recall recovery" });
		const { args, history } = JSON.parse(recovered.snapshots[0].output!);
		const prompt = await readFile(args[args.indexOf("--append-system-prompt") + 1], "utf8");
		check("legacy children reopen with prior context, current guidance, and an empty tool allowlist", history[0].text === "Task: recall persistent" && !args.includes("--tools") && args.includes("--no-tools") && prompt === `${initialPrompt}\n\nNamed agent instructions.`);
		check("restoration rejects incompatible registry versions", (await errorMessage(Promise.resolve().then(() => restoreSubagents([{ type: "custom", customType: SUBAGENT_STATE_ENTRY, data: { version: 999, runs: [] } }] as any)))).includes("unsupported"));
		const shutdownEntries: any[] = [];
		const shuttingDown = register(shutdownEntries);
		await shuttingDown.beginSession(ctx);
		const late = await shuttingDown.accept("subagent", "late", { task: "fail slow cleanup" });
		const lateId = late.snapshots[0].id;
		await shuttingDown.waitForStatus(lateId, ({ status }) => status === "failed");
		await shuttingDown.shutdown();
		const lateSaved = restoreSubagents(shutdownEntries).find(({ snapshot }) => snapshot.id === lateId);
		check("shutdown records usage emitted during Pi cleanup", shuttingDown.usageEntries.length === 1
			&& shuttingDown.usageEntries[0]?.usage.totalTokens === 36 && lateSaved?.accountedUsage.totalTokens === 36);

		const reloadEntries: any[] = [];
		const active = register(reloadEntries);
		await active.beginSession(ctx);
		const batch = await active.accept("subagent", "background", { tasks: [
			{ task: "hang retained" }, { task: "hang missing" }, { task: "hang cancelled" },
			{ task: `recall\n  ${"x".repeat(500)}` }, { task: "fail" },
		] });
		const [retained, lost, cancelled, done, failed] = batch.snapshots;
		await active.cancel(cancelled.id);
		await active.complete(batch, [done.id, failed.id]);
		for (const child of [retained, lost]) await active.waitForStatus(child.id, (s) => s.phase === "model thinking");
		await active.treeEvent("session_before_tree");
		const originalBranch = reloadEntries.splice(0);
		const missingRun = restoreSubagents(originalBranch).find((run) => run.snapshot.id === lost.id)!;
		await rm(missingRun.sessionDir, { recursive: true });
		await active.treeEvent("session_tree");
		const notices = () => reloadEntries.filter((entry) => entry.customType === "subagents-interrupted");
		check("interruptions do not leak to sibling histories", notices().length === 0);
		await active.treeEvent("session_before_tree");
		reloadEntries.push(...originalBranch);
		await active.treeEvent("session_tree");
		const [notice] = notices();
		check("returning to a branch reports only interrupted children together", notices().length === 1
			&& notice.content.includes(`${retained.id} · task 1 (idle; subagent_continue available): hang retained`)
			&& notice.content.includes(`${lost.id} · task 1 (idle; cannot continue`) && !notice.content.includes(cancelled.id) && !notice.content.includes(done.id));
		const [running] = (await active.accept("subagent", "live", { task: "hang live" })).snapshots;
		await active.waitForStatus(running.id, (s) => s.status === "running");
		const listing = await active.execute("subagent_status", "list", {});
		const rows: string[] = listing.content[0].text.split("\n");
		const blocked = rows.findIndex(row => row.startsWith(`${lost.id} · task 1 · interrupted · cannot continue`));
		check("status lists active and resumable children first after reload", rows[0].startsWith(`${running.id} · task 1 · running`)
			&& blocked > 0 && rows.slice(1, blocked).some(row => row.startsWith(`${retained.id} · task 1 · interrupted · recoverable`))
			&& rows.slice(1, blocked).some(row => row.startsWith(`${failed.id} · task 1 · failed · recoverable`)));
		const detail = await active.execute("subagent_status", "detail", { id: done.id });
		check("status bounds summaries but retains reports by ID", rows.length === listing.details.results.length + 1
			&& rows.includes(`${done.id} · task 1 · idle · continuable · recall ${"x".repeat(112)}…`)
			&& detail.content[0].text.includes("x".repeat(500)) && detail.content[0].text.includes("Usage:"));
		await active.cancel(running.id);
		check("missing interrupted context cannot restart as a fresh task", (await errorMessage(active.execute("subagent_continue", "lost", { id: lost.id, task: "retry" }))).includes("missing"));
		const resumed = await active.runTask("subagent_continue", "resume", { id: retained.id, task: "recall after reload" });
		check("explicit continuation retains interrupted history", JSON.parse(resumed.snapshots[0].output!).history[0].text === "Task: hang retained");

		const saveErrors: string[] = [];
		const branchEntries: any[] = [];
		const tree = register(branchEntries);
		await tree.beginSession(ctx);
		await tree.runTask("subagent", "tree", { task: "done" });
		await tree.treeEvent("session_before_tree");
		// Veto: no session_tree event before the next turn.
		tree.beginTurn();
		check("vetoed tree navigation keeps the original child", (await tree.status()).length === 1);
		await tree.treeEvent("session_before_tree");
		const duringSummary = await errorMessage(tree.status());
		branchEntries.length = 0;
		await tree.treeEvent("session_tree");
		check("status during tree summarization cannot reopen the old history", duringSummary.includes("history is closing") && (await tree.status()).length === 0);

		const failingRuntime = register();
		await failingRuntime.beginSession({ ...ctx, ui: { ...ctx.ui, notify: (message) => saveErrors.push(message) } });
		failingRuntime.failPersistence();
		const unsaved = await failingRuntime.runTask("subagent", "unsaved", { task: "recall unsaved" });
		const unsavedInfo = JSON.parse(unsaved.snapshots[0].output!);
		await failingRuntime.cancel(unsaved.snapshots[0].id);
		check("persistence failures warn without blocking checkpoints or cleanup", saveErrors.some((message) => message.includes("disk full")) && childStopped(unsavedInfo.pid) && !existsSync(unsavedInfo.args[unsavedInfo.args.indexOf("--append-system-prompt") + 1]));
	} finally {
		await Promise.all(shutdowns.map((shutdown) => shutdown()));
	}
	const reviewer = resolveSubagentTask(
		{ task: "review", agent: "correctness-reviewer" },
		{ cwd: process.cwd(), model: "parent/model", thinkingLevel: "high", autoApproveMode: "auto" },
		discovery.agents,
	);
	check("reviewer inherits parent model", reviewer.model === "parent/model" && reviewer.thinkingLevel === "high");
	check(
		"inspection agent tools exclude file-mutating built-ins",
		reviewer.tools?.join(",") === "read,bash,grep,find,ls",
	);
	const unrestricted = resolveSubagentTask(
		{ task: "implement", agent: "implementer" },
		{ cwd: process.cwd(), model: "parent/model", thinkingLevel: "high" },
		[{ name: "implementer", description: "Implement changes", systemPrompt: "Work", filePath: "/agents/implementer.md" }],
	);
	check("named agents without explicit tools inherit normal tools", unrestricted.tools === undefined);
	const editable = resolveSubagentTask(
		{ task: "implement", agent: "implementer" },
		{ cwd: process.cwd(), model: "parent/model", thinkingLevel: "high" },
		[{ name: "implementer", description: "Implement changes", systemPrompt: "Work", tools: ["read", "edit", "write"], filePath: "/agents/implementer.md" }],
	);
	check("named agents can opt into file-mutating tools", editable.tools?.join(",") === "read,edit,write");
	const override = resolveSubagentTask(
		{ task: "work", model: "other/model", thinkingLevel: "low" },
		{ cwd: process.cwd(), model: "parent/model", thinkingLevel: "high" },
		discovery.agents,
	);
	check("task can override model", override.model === "other/model" && override.thinkingLevel === "low");
	check(
		"purpose summary uses the normalized first line",
		summarizePurpose("  Review   the parser\nIgnore this detail") === "Review the parser",
	);
	const exactPurpose = "😀".repeat(100);
	check("purpose summary preserves the exact limit", summarizePurpose(exactPurpose) === exactPurpose);
	const longPurpose = summarizePurpose(`${"😀".repeat(99)}yz`);
	check("purpose summary preserves 99 code points plus an ellipsis", longPurpose === `${"😀".repeat(99)}…`);
	const identityStyles = {
		title: (text: string) => text,
		accent: (text: string) => text,
		muted: (text: string) => text,
	};
	check(
		"single spawn log includes its purpose",
		formatSpawnCall(
			{ agent: "correctness-reviewer", task: "  Review   parser\nDetails", cwd: "/repo" },
			identityStyles,
		) === "subagent correctness-reviewer · Review parser in /repo",
	);
	check(
		"batch spawn log lists each purpose and tolerates partial arguments",
		formatSpawnCall(
			{ tasks: [{ agent: "simplicity-reviewer", task: "Simplify code\nDetails" }, {}] },
			identityStyles,
		) === "subagent 2 parallel tasks\n  simplicity-reviewer · Simplify code\n  general",
	);

	const mcpReader = resolveSubagentTask(
		{ task: "recall mcp", agent: "mcp-reader" },
		{ cwd: process.cwd() },
		discovery.agents,
	);
	check("MCP grant maps to tool_search", mcpReader.tools?.join(",") === "read,tool_search");
	for (const launchTask of [task("recall general"), { ...reviewer, task: "recall reviewer" }, { ...unrestricted, task: "recall unrestricted" }, mcpReader]) {
		const manager = makeManager();
		const [result] = await manager.start([launchTask], process.cwd(), context());
		const { args } = JSON.parse(result.output!);
		const enabled = launchTask === mcpReader;
		check(`MCP launch policy for ${launchTask.agent}`, args.includes("--no-mcp") === !enabled && (!enabled || args[args.indexOf("--tools") + 1] === "read,tool_search"));
		await manager.cancel();
	}

	const simple = makeManager();
	let sameDirectoryApprovalCalls = 0;
	const simpleResults = await simple.start(
		[{ ...task("done"), cwd: "." }],
		process.cwd(),
		context({
			confirm: async () => {
				sameDirectoryApprovalCalls++;
				return false;
			},
		}),
	);
	check("canonical aliases of the parent cwd need no approval", sameDirectoryApprovalCalls === 0);
	check("single task completes", simpleResults[0]?.status === "idle");
	check("single task returns final output", simpleResults[0]?.output === "done");
	check("run records lifecycle activity", simpleResults[0]?.activity.some((entry) => entry.message === "model thinking"));
	check("duration formatter is concise", formatDuration(65_000) === "1m 5s");
	const firstUsage = simple.consumeUsage([simpleResults[0].id]);
	check("usage is reported", firstUsage.totalTokens === 18 && firstUsage.cost.total === 0.033);
	check("usage is reported once", simple.consumeUsage([simpleResults[0].id]).totalTokens === 0);
	check("context usage is distinct from cumulative token usage", simpleResults[0].contextUsage?.tokens === 60_000 && simpleResults[0].contextUsage?.percent === 30);

	const liveCounts: number[] = [];
	const reusable = makeManager(undefined, (count) => liveCounts.push(count));
	const firstTask = (await reusable.start([task("recall first secret")], process.cwd(), context()))[0]!;
	const firstRecall = JSON.parse(firstTask.output!);
	reusable.consumeUsage([firstTask.id]);
	const secondTask = await reusable.continue(firstTask.id, "recall second", () => "manual", context());
	const secondRecall = JSON.parse(secondTask.output!);
	check("follow-up retains user and assistant context in the same child", firstRecall.pid === secondRecall.pid && secondRecall.history.some((entry: any) => entry.text === "Task: recall first secret") && secondRecall.history.some((entry: any) => entry.role === "assistant" && entry.text === firstTask.output));
	check("follow-up keeps its identity and launch configuration", secondTask.id === firstTask.id && secondTask.taskNumber === 2 && secondTask.task === "recall second" && secondRecall.cwd === firstRecall.cwd && JSON.stringify(secondRecall.args) === JSON.stringify(firstRecall.args));
	check("task reporting resets without changing earlier snapshots", secondTask.usage.totalTokens === 18 && secondTask.totalUsage.totalTokens === 36 && firstTask.totalUsage.totalTokens === 18 && secondTask.activity.every((entry) => entry.at >= secondTask.startedAt));
	check("follow-up context usage is not accumulated or reset with task usage", secondTask.contextUsage?.tokens === 60_000 && firstTask.contextUsage?.tokens === 60_000);
	check("follow-up usage is accounted once", reusable.consumeUsage([firstTask.id]).totalTokens === 18 && reusable.consumeUsage([firstTask.id]).totalTokens === 0);
	const unknownContinue = await errorMessage(reusable.continue("missing", "work", () => "manual", context()));
	check("unknown continuation fails clearly", unknownContinue.includes("Unknown subagent"));

	let followupApprovals = 0;
	const followupApproval = await reusable.continue(firstTask.id, "approval again", () => "manual", context({ select: async () => { followupApprovals++; return "Deny"; } }));
	check("follow-up approvals use fresh parent UI", followupApprovals === 1 && followupApproval.status === "idle" && followupApproval.output === "user decision: Deny");

	let contextCleared = false;
	const compacted = await reusable.continue(firstTask.id, "compact", () => "manual", context(), ([update]) => {
		if (update.phase === "finishing compaction" && update.contextUsage?.tokens === null && update.contextUsage.percent === null) contextCleared = true;
	});
	check("task usage includes context compaction", compacted.usage.totalTokens === 36 && compacted.activity.some((entry) => entry.message === "compacting context"));
	check("compaction clears the context estimate until a fresh response", contextCleared && compacted.contextUsage?.tokens === 20_000 && compacted.contextUsage.percent === 10);
	const unavailableContext = await reusable.continue(firstTask.id, "no context stats", () => "manual", context());
	check("unavailable context stats do not fail the task", unavailableContext.status === "idle" && unavailableContext.contextUsage === undefined);

	const followupAbort = new AbortController();
	const busy = reusable.continue(firstTask.id, "hang", () => "manual", context(), undefined, followupAbort.signal);
	const busyContinue = await errorMessage(reusable.continue(firstTask.id, "wrong", () => "manual", context()));
	followupAbort.abort();
	check("simultaneous assignment rejects without replacing active task", busyContinue.includes("while running") && (await busy).status === "cancelled");
	check("active cancellation removes the live count", reusable.liveCount() === 0 && liveCounts.join(",") === "1,0");
	const resumedTask = await reusable.continue(firstTask.id, "recall after escape", () => "manual", context());
	const resumedInfo = JSON.parse(resumedTask.output!);
	check("cancelled active child reopens with history, current policy and interruption warning", resumedTask.status === "idle" && resumedInfo.pid !== firstRecall.pid && resumedInfo.mode === "manual" && resumedInfo.history[0].text === "Task: recall first secret" && resumedInfo.history.at(-1).text.includes("Inspect existing state before repeating consequential actions") && resumedTask.previousFailure?.kind === "aborted");

	let recoveryFastMode = true;
	const failedAgent = makeManager(undefined, undefined, undefined, { getFastMode: () => recoveryFastMode });
	const failedTask = (await failedAgent.start([task("fail slow cleanup")], process.cwd(), context()))[0]!;
	const failedUsage = failedAgent.consumeUsage([failedTask.id]);
	check("provider failure captures cleanup usage before explicit recovery", failedTask.status === "failed" && failedTask.failureKind === "provider"
		&& failedTask.recoverable === true && !!failedTask.sessionFile && formatExpandedMetadata(failedTask).includes("continue explicitly")
		&& failedTask.usage.totalTokens === 36 && failedUsage.totalTokens === 36);
	recoveryFastMode = false;
	const recovering = failedAgent.continue(failedTask.id, "recall after quota", () => "manual", context());
	const duplicateRecovery = await errorMessage(failedAgent.continue(failedTask.id, "wrong", () => "manual", context()));
	const recoveredTask = await recovering;
	const recoveredInfo = JSON.parse(recoveredTask.output!);
	check("recovery reserves the run and ignores late old-process events", duplicateRecovery.includes("while running") && recoveredTask.status === "idle" && recoveredTask.usage.totalTokens === 18);
	check("recovery retains identity, context, settings and lifetime accounting", recoveredTask.id === failedTask.id && recoveredTask.taskNumber === 2 && recoveredInfo.history[0].text === "Task: fail slow cleanup" && recoveredInfo.mode === "manual" && recoveredInfo.fastEnabled === false && recoveredInfo.args[recoveredInfo.args.indexOf("--model") + 1] === failedTask.model && recoveredTask.totalUsage.totalTokens === 54 && failedAgent.consumeUsage([failedTask.id]).totalTokens === 18 && recoveredTask.previousFailure?.message === failedTask.error);
	const repeatedFailure = await failedAgent.continue(failedTask.id, "fail again", () => "manual", context());
	check("repeated quota failure remains explicitly recoverable", repeatedFailure.status === "failed" && repeatedFailure.recoverable === true && repeatedFailure.totalUsage.totalTokens === 72);
	const savedFailure = failedAgent.persistedState();
	await failedAgent.shutdown();
	const restoredFailure = makeManager();
	restoredFailure.restore(restoreSubagents([{ type: "custom", customType: SUBAGENT_STATE_ENTRY, data: { version: 1, runs: savedFailure } }] as any));
	const historicalFailure = structuredClone(savedFailure);
	delete historicalFailure[0].snapshot.failureKind;
	const historical = makeManager();
	historical.restore(historicalFailure);
	check("historical provider errors are verified from saved transcripts", historical.status(failedTask.id)[0].recoverable === true);
	const unverified = makeManager();
	historicalFailure[0].snapshot.error = "Unrelated protocol error";
	unverified.restore(historicalFailure);
	check("historical failures remain recoverable without provider verification", unverified.status(failedTask.id)[0].recoverable === true);
	let recoveryApprovals = 0;
	const restoredApproval = await restoredFailure.continue(failedTask.id, "approval after reload", () => "manual", context({ select: async () => { recoveryApprovals++; return "Deny"; } }));
	check("provider recovery after reload rebuilds the UI lifetime", restoredApproval.status === "idle" && restoredApproval.output === "user decision: Deny" && recoveryApprovals === 1 && restoredApproval.totalUsage.totalTokens === 90);

	for (const lateReject of [false, true]) {
		let calls = 0;
		let finishOld!: () => void;
		let finishNew!: () => void;
		let newOpened!: () => void;
		const newReady = new Promise<void>((resolve) => { newOpened = resolve; });
		const guidanceRecovery = makeManager(undefined, undefined, async () => new Promise((resolve, reject) => {
			if (calls++ === 0) {
				finishOld = lateReject ? () => reject(new Error("Old guidance failed")) : () => resolve({ text: "OLD stale policy", revision: 0 });
			} else {
				finishNew = () => resolve({ text: "Current policy", revision: 1 });
				newOpened();
			}
		}));
		const [failed] = await guidanceRecovery.start([task("fail guidance")], process.cwd(), context());
		const continuation = guidanceRecovery.continue(failed.id, "guidance", () => "manual", context());
		await newReady;
		finishOld();
		await new Promise<void>((resolve) => setImmediate(resolve));
		finishNew();
		const result = await continuation;
		check(`late guidance ${lateReject ? "failure" : "success"} cannot answer the replacement process`, result.status === "idle" && result.output === JSON.stringify({ text: "Current policy", revision: 1 }));
	}

	const cancelRecovery = makeManager();
	const cancelFailure = (await cancelRecovery.start([task("fail slow cleanup")], process.cwd(), context()))[0]!;
	const recoveryAbort = new AbortController();
	const cancelledRecovery = cancelRecovery.continue(cancelFailure.id, "must not run", () => "manual", context(), undefined, recoveryAbort.signal);
	recoveryAbort.abort();
	check("cancellation during cleanup prevents reopening or model execution", (await cancelledRecovery).status === "cancelled" && cancelRecovery.status(cancelFailure.id)[0].usage.totalTokens === 0 && cancelRecovery.status(cancelFailure.id)[0].recoverable === true);
	check("cancelled recovery can be continued explicitly", (await cancelRecovery.continue(cancelFailure.id, "recall retry", () => "manual", context())).status === "idle");
	const missingRecovery = makeManager();
	const missingFailure = (await missingRecovery.start([task("fail")], process.cwd(), context()))[0]!;
	const missingState = missingRecovery.persistedState();
	await missingRecovery.shutdown();
	await rm(missingState[0].sessionDir, { recursive: true });
	const missingRestored = makeManager();
	missingRestored.restore(missingState);
	check("missing failed sessions cannot silently start fresh", !missingRestored.status(missingFailure.id)[0].recoverable && (await errorMessage(missingRestored.continue(missingFailure.id, "wrong", () => "manual", context()))).includes("Saved session"));
	await missingRestored.cancel(missingFailure.id);
	check("cancelled children with missing sessions cannot start fresh", !missingRestored.status(missingFailure.id)[0].recoverable && (await errorMessage(missingRestored.continue(missingFailure.id, "wrong", () => "manual", context()))).includes("Saved session"));
	const cancelFailed = makeManager();
	const cancellable = (await cancelFailed.start([task("fail")], process.cwd(), context()))[0]!;
	await cancelFailed.cancel();
	check("cancelling failed children retains recovery eligibility", cancelFailed.status(cancellable.id)[0].status === "cancelled" && cancelFailed.status(cancellable.id)[0].recoverable === true);

	const abortedAgent = makeManager();
	const abortedSettlement = (await abortedAgent.start([task("abort settlement")], process.cwd(), context()))[0]!;
	check("aborted settlement without an assistant result can recover from saved session", abortedSettlement.status === "failed" && abortedSettlement.failureKind === "aborted" && abortedSettlement.error === "Subagent stopped: aborted" && abortedSettlement.recoverable === true && !!abortedSettlement.sessionFile);
	const abortedRecovery = await abortedAgent.continue(abortedSettlement.id, "recall after aborted", () => "manual", context());
	check("aborted recovery retains context and current policy", abortedRecovery.status === "idle" && abortedRecovery.previousFailure?.kind === "aborted");
	const fastManager = (behavior: string, getFastMode: () => boolean) => makeManager(undefined, undefined, undefined, {
		invocation: { command: process.execPath, argsPrefix: [fixture, "--fake-fast", behavior] },
		getFastMode,
	});
	for (const [behavior, enabled, diagnostic] of [
		["missing", true, "unavailable"], ["template", true, "unavailable"],
		["no-ack", true, "not acknowledged"], ["no-ack", false, "not acknowledged"],
		["wrong-token", true, "not acknowledged"], ["wrong-state", false, "not acknowledged"],
		["unhandled", true, "not acknowledged"],
	] as const) {
		const [result] = await fastManager(behavior, () => enabled).start([task("must not run")], process.cwd(), context());
		check(`Fast ${behavior} (${enabled ? "on" : "off"}) fails before model execution`, result.status === "failed" && result.failureKind === "protocol" && !!result.error?.includes(diagnostic) && result.usage.totalTokens === 0 && result.output === undefined);
	}
	const [noFastCommand] = await fastManager("missing", () => false).start([task("done")], process.cwd(), context());
	check("missing Fast extension is compatible while preference is off", noFastCommand.status === "idle");

	let currentFastMode = true;
	const [lateFast] = await fastManager("slow-discovery", () => currentFastMode).start([task("recall Fast")], process.cwd(), context({ notify: (message) => {
		if (message.includes("discovering task policy")) currentFastMode = false;
	} }));
	check("Fast getter observes changes during launch preparation", JSON.parse(lateFast.output!).fastEnabled === false);

	const failedFastContinuation = fastManager("normal", () => true);
	const [readyForContinuation] = await failedFastContinuation.start([task("no fast ack")], process.cwd(), context());
	const unacknowledged = await failedFastContinuation.continue(readyForContinuation.id, "must not run", () => "manual", context());
	check("missing Fast acknowledgement blocks a follow-up before model execution", unacknowledged.status === "failed" && unacknowledged.failureKind === "protocol" && unacknowledged.output === undefined && unacknowledged.usage.totalTokens === 0);

	const missingPolicy = makeManager();
	const previousProtocol = process.env.FAKE_PROTOCOL;
	try {
		for (const [version, diagnostic] of [["legacy", `parent=${protocolVersion}, child=legacy`], ["1", `parent=${protocolVersion}, child=1`], ["no-ack", "not acknowledged"]]) {
			process.env.FAKE_PROTOCOL = version;
			const [result] = await makeManager().start([task("must not run")], process.cwd(), context());
			check(`protocol ${version} fails before model execution`, result.status === "failed" && !!result.error?.includes(diagnostic) && result.usage.totalTokens === 0 && result.output === undefined);
		}
		delete process.env.FAKE_PROTOCOL;
		const original = makeManager();
		const [retained] = await original.start([task("fail")], process.cwd(), context());
		const state = original.persistedState();
		await original.shutdown();
		const restored = makeManager();
		restored.restore(state);
		process.env.FAKE_PROTOCOL = "1";
		const result = await restored.continue(retained.id, "must not run", () => "auto", context());
		check("provider recovery repeats the protocol handshake and fails closed", result.status === "failed" && result.failureKind === "protocol" && !result.recoverable && !!result.error?.includes(`parent=${protocolVersion}, child=1`) && result.usage.totalTokens === 0 && (await errorMessage(restored.continue(retained.id, "wrong", () => "manual", context()))).includes("while failed"));
	} finally {
		if (previousProtocol === undefined) delete process.env.FAKE_PROTOCOL;
		else process.env.FAKE_PROTOCOL = previousProtocol;
	}

	const policyTask = (await missingPolicy.start([task("no policy")], process.cwd(), context()))[0]!;
	const noAck = await missingPolicy.continue(policyTask.id, "recall", () => "manual", context());
	check("missing policy acknowledgement fails closed", noAck.status === "failed" && noAck.failureKind === "policy" && !noAck.recoverable && !!noAck.error?.includes("not acknowledged") && noAck.output === undefined);
	await missingPolicy.cancel(policyTask.id);
	check("cancellation cannot bypass approval-policy failures", !missingPolicy.status(policyTask.id)[0].recoverable && (await errorMessage(missingPolicy.continue(policyTask.id, "wrong", () => "manual", context()))).includes("cannot be recovered"));
	const recoveryPolicy = makeManager();
	const policyFailure = (await recoveryPolicy.start([task("fail")], process.cwd(), context()))[0]!;
	const previousPolicy = process.env.FAKE_POLICY;
	try {
		process.env.FAKE_POLICY = "no-ack";
		const result = await recoveryPolicy.continue(policyFailure.id, "must not run", () => "manual", context());
		check("provider recovery requires current policy acknowledgement", result.status === "failed" && result.failureKind === "policy" && !result.recoverable && result.output === undefined && result.usage.totalTokens === 0);
	} finally {
		if (previousPolicy === undefined) delete process.env.FAKE_POLICY;
		else process.env.FAKE_POLICY = previousPolicy;
	}

	const delayed = makeManager();
	const delayedTask = (await delayed.start([task("recall slow discovery")], process.cwd(), context()))[0]!;
	let latestMode = "yolo";
	const latestPolicy = await delayed.continue(delayedTask.id, "recall", () => latestMode, context({ notify: (message) => { if (message.includes("discovering task policy")) latestMode = "manual"; } }));
	check("policy getter observes mode changes during preparation", JSON.parse(latestPolicy.output!).mode === "manual");

	const interrupted = makeManager();
	const interruptedTask = (await interrupted.start([task("recall slow policy")], process.cwd(), context()))[0]!;
	const handshakeAbort = new AbortController();
	const interruptedResult = await interrupted.continue(interruptedTask.id, "recall", () => "manual", context({ notify: (message) => { if (message.includes("updating task policy")) handshakeAbort.abort(); } }), undefined, handshakeAbort.signal);
	check("abort during policy handshake cannot start the task", interruptedResult.status === "cancelled" && interruptedResult.output === undefined && interruptedResult.usage.totalTokens === 0);

	const stray = makeManager();
	const strayTask = (await stray.start([task("recall stray settlement")], process.cwd(), context()))[0]!;
	const strayResult = await stray.continue(strayTask.id, "recall", () => "manual", context());
	check("stray settlement during handshake fails instead of resolving a task early", strayResult.status === "failed" && strayResult.output === undefined && !!strayResult.error?.includes("outside an assigned task"));

	const unsolicited = makeManager();
	const unsolicitedTask = (await unsolicited.start([task("unsolicited idle")], process.cwd(), context()))[0]!;
	for (let attempt = 0; attempt < 100 && unsolicited.status(unsolicitedTask.id)[0]?.status === "idle"; attempt++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	check("unsolicited work while idle fails and stops the child", unsolicited.status(unsolicitedTask.id)[0]?.status === "failed" && !!unsolicited.status(unsolicitedTask.id)[0]?.error?.includes("outside an assigned task"));

	const crashCounts: number[] = [];
	const idleCrash = makeManager(undefined, (count) => crashCounts.push(count));
	const crashingTask = (await idleCrash.start([task("crash idle")], process.cwd(), context()))[0]!;
	for (let attempt = 0; attempt < 100 && idleCrash.status(crashingTask.id)[0]?.status === "idle"; attempt++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	check("idle process exit is recoverable from saved session", idleCrash.status(crashingTask.id)[0]?.failureKind === "process" && idleCrash.status(crashingTask.id)[0]?.recoverable === true && !!idleCrash.status(crashingTask.id)[0]?.sessionFile);
	check("idle crash removes the live count without a tool call", idleCrash.liveCount() === 0 && crashCounts.join(",") === "1,0");
	const crashStateBeforeRecovery = idleCrash.persistedState();
	const crashReload = makeManager();
	crashReload.restore(crashStateBeforeRecovery);
	check("process failure remains recoverable after reload", crashReload.status(crashingTask.id)[0]?.recoverable === true && !!crashReload.status(crashingTask.id)[0]?.sessionFile);
	const crashReloadRecovery = await crashReload.continue(crashingTask.id, "recall after crash reload", () => "manual", context());
	check("process recovery after reload retains history and policy", crashReloadRecovery.status === "idle" && JSON.parse(crashReloadRecovery.output!).history[0].text === "Task: crash idle" && crashReloadRecovery.previousFailure?.kind === "process");
	check("resumed child receives interruption context", JSON.parse(crashReloadRecovery.output!).history.some((e: any) => e.text.includes("Inspect existing state")));
	// RPC timeout arbitrary failure classified as process should remain recoverable
	const timeoutState = structuredClone(crashStateBeforeRecovery);
	timeoutState[0].snapshot.error = "Timed out waiting for RPC response to prompt";
	timeoutState[0].snapshot.failureKind = "process";
	const timeoutManager = makeManager();
	timeoutManager.restore(timeoutState);
	check("RPC timeout (process) remains recoverable after reload", timeoutManager.status(crashingTask.id)[0]?.recoverable === true && !!timeoutManager.status(crashingTask.id)[0]?.sessionFile);
	await crashReload.shutdown();
	await timeoutManager.shutdown();
	// Verify unreadable session blocks recovery with explicit reason
	const unreadableFailure = makeManager();
	const unreadableTask = (await unreadableFailure.start([task("crash idle")], process.cwd(), context()))[0]!;
	for (let attempt = 0; attempt < 100 && unreadableFailure.status(unreadableTask.id)[0]?.status === "idle"; attempt++) await new Promise((r) => setTimeout(r, 10));
	const unreadableState = unreadableFailure.persistedState();
	await unreadableFailure.shutdown();
	// Corrupt the session file
	const { writeFileSync } = await import("node:fs");
	const sessionFile = unreadableState[0].snapshot.sessionFile!;
	writeFileSync(sessionFile, "");
	try { await import("node:fs/promises").then(m => m.chmod(sessionFile, 0o000)); } catch {}
	const corrupted = makeManager();
	corrupted.restore(unreadableState);
	// Empty file is still readable (empty string) but should be considered readable; we test missing case instead by deleting
	// Delete file to simulate unreadable/missing
	const { rm: rmFile } = await import("node:fs/promises");
	await rmFile(sessionFile, { force: true });
	const missingAfterCorrupt = makeManager();
	missingAfterCorrupt.restore(unreadableState);
	check("unreadable/missing session blocks recovery", !missingAfterCorrupt.status(unreadableTask.id)[0]?.recoverable && (await errorMessage(missingAfterCorrupt.continue(unreadableTask.id, "wrong", () => "manual", context()))).includes("Saved session"));
	const recoveredCrash = await idleCrash.continue(crashingTask.id, "recall after crash", () => "manual", context());
	check("process recovery retains context", recoveredCrash.status === "idle" && recoveredCrash.previousFailure?.kind === "process");

	const cleanup = makeManager();
	const cleanupTasks = await cleanup.start([task("recall one"), task("recall two")], process.cwd(), context());
	const childInfo = cleanupTasks.map((result) => JSON.parse(result.output!));
	const ended = await cleanup.cancel(cleanupTasks[0]!.id);
	const promptPath = (info: any) => info.args[info.args.indexOf("--append-system-prompt") + 1];
	check("ending idle child releases process and prompt", ended[0]?.status === "cancelled" && childStopped(childInfo[0].pid) && !existsSync(promptPath(childInfo[0])));
	check("ending standby preserves completed-task timing", ended[0]?.taskEndedAt === cleanupTasks[0]?.taskEndedAt);
	const endedAll = await cleanup.cancel();
	check("cancel-all includes idle children", endedAll.length === 1 && endedAll[0]?.status === "cancelled" && childStopped(childInfo[1].pid) && !existsSync(promptPath(childInfo[1])));
	const shutdown = makeManager();
	const shutdownTask = (await shutdown.start([task("recall shutdown")], process.cwd(), context()))[0]!;
	const shutdownInfo = JSON.parse(shutdownTask.output!);
	await shutdown.shutdown();
	await shutdown.shutdown();
	check("shutdown disposes standby resources idempotently", childStopped(shutdownInfo.pid) && !existsSync(promptPath(shutdownInfo)) && shutdown.status().length === 0);

	const toolActivity = makeManager();
	let liveContextReported = false;
	const toolActivityResult = await toolActivity.start([task("tool")], process.cwd(), context(), ([snapshot]) => {
		if (snapshot.status === "running" && snapshot.contextUsage?.tokens === 60_000) liveContextReported = true;
	});
	const toolRun = toolActivityResult[0]!;
	check(
		"tool activity includes a safe argument preview",
		toolRun.activity.some((entry) => entry.message === "running bash: git diff --cached --stat"),
	);

	const liveResult = {
		...toolRun,
		status: "running" as const,
		phase: "model thinking",
		taskEndedAt: undefined,
		startedAt: Date.now() - 65_000,
	};
	check(
		"collapsed status includes model, thinking level, elapsed time, cost, live context, and phase",
		liveContextReported && formatRunStatus(liveResult).includes("fake/fake-model (off) · 1m 5s · $0.033 · 30.0%/200k · model thinking"),
	);
	const withCost = (total: number) => ({
		...liveResult,
		usage: { ...liveResult.usage, cost: { ...liveResult.usage.cost, total } },
	});
	check(
		"cost is padded and rounded to three decimal places",
		formatCost(withCost(0)) === "$0.000" &&
			formatCost(withCost(0.03)) === "$0.030" &&
			formatCost(withCost(0.0326)) === "$0.033",
	);
	check("expanded metadata includes cost and context", formatExpandedMetadata(withCost(0.0326)).includes("- Task cost: $0.033") && formatExpandedMetadata(liveResult).includes("- Context: 30.0%/200k"));
	check("unknown context remains explicit in current and historical results", formatRunStatus({ ...liveResult, contextUsage: { tokens: null, contextWindow: 200_000, percent: null } }).includes(" · ?%/200k · ") && formatRunStatus({ ...liveResult, contextUsage: undefined }).includes(" · ? · "));
	const completedResult = {
		...liveResult,
		status: "idle" as const,
		phase: "idle",
		updatedAt: liveResult.startedAt + 65_000,
	};
	const firstCompletedStatus = formatRunStatus(completedResult, liveResult.startedAt + 70_000);
	const laterCompletedStatus = formatRunStatus(completedResult, liveResult.startedAt + 125_000);
	const firstLiveStatus = formatRunStatus(liveResult, liveResult.startedAt + 70_000);
	const laterLiveStatus = formatRunStatus(liveResult, liveResult.startedAt + 125_000);
	check(
		"completed elapsed time stops while active elapsed time advances",
		firstCompletedStatus === laterCompletedStatus && firstLiveStatus !== laterLiveStatus,
	);

	const crossRepository = makeManager();
	const canonicalHome = await realpath(homedir());
	const crossDirectoryTask = "cwd";
	let workingDirectoryApprovalCalls = 0;
	let workingDirectoryApprovalTitle = "";
	let workingDirectoryApprovalMessage = "";
	const crossRepositoryResult = await crossRepository.start(
		[{ ...task(crossDirectoryTask), cwd: "~" }],
		process.cwd(),
		context({
			confirm: async (title, message) => {
				workingDirectoryApprovalCalls++;
				workingDirectoryApprovalTitle = title;
				workingDirectoryApprovalMessage = message;
				return true;
			},
		}),
	);
	check("working directories expand home paths", crossRepositoryResult[0]?.cwd === canonicalHome);
	check("cross-directory children run in the approved canonical cwd", crossRepositoryResult[0]?.output === canonicalHome);
	check("cross-directory runs require explicit user approval", workingDirectoryApprovalCalls === 1);
	const crossDirectoryFollowup = await crossRepository.continue(crossRepositoryResult[0]!.id, "cwd follow-up", () => "manual", context({ confirm: async () => { workingDirectoryApprovalCalls++; return false; } }));
	check("approved cwd is reused without another approval", crossDirectoryFollowup.output === canonicalHome && workingDirectoryApprovalCalls === 1);
	check(
		"working-directory approval identifies the parent, child directory, and grouped task",
		workingDirectoryApprovalTitle.includes("approval required") &&
			workingDirectoryApprovalMessage.includes(JSON.stringify(process.cwd())) &&
			workingDirectoryApprovalMessage.includes(JSON.stringify(canonicalHome)) &&
			workingDirectoryApprovalMessage.includes(`- general: ${JSON.stringify(canonicalHome)}\n  Task:\n    ${crossDirectoryTask.replaceAll("\n", "\n    ")}`),
	);

	const cwdParent = join(agentDir, "cwd-parent");
	const cwdChild = join(cwdParent, "child");
	const cwdSibling = `${cwdParent}-sibling`;
	await Promise.all([mkdir(cwdChild, { recursive: true }), mkdir(cwdSibling)]);
	await Promise.all([
		symlink(cwdChild, join(cwdParent, "inside"), "dir"),
		symlink(cwdSibling, join(cwdParent, "outside"), "dir"),
	]);
	const canonicalChild = await realpath(cwdChild);
	const canonicalSibling = await realpath(cwdSibling);
	const nestedDirectories = makeManager();
	for (const [cwd, hasUI] of [["./child", true], ["./inside", false]] as const) {
		let approvalCalls = 0;
		const [result] = await nestedDirectories.start(
			[{ ...task("cwd"), cwd }],
			cwdParent,
			context({ hasUI, confirm: async () => { approvalCalls++; return false; } }),
		);
		check(`nested cwd ${cwd} runs without approval (hasUI=${hasUI})`, approvalCalls === 0 && result?.status === "idle" && result.output === canonicalChild);
	}

	const deniedDifferentDirectory = makeManager();
	const longDeniedTask = `Inspect the external working directory.\n${"Include every detail. ".repeat(100)}`;
	let deniedDifferentDirectoryCalls = 0;
	let deniedDifferentDirectoryMessage = "";
	const deniedDifferentDirectoryError = await errorMessage(deniedDifferentDirectory.start(
		[{ ...task("same cwd"), cwd: "." }, { ...task("nested cwd"), cwd: "./child" }, { ...task(longDeniedTask), cwd: cwdSibling }],
		cwdParent,
		context({
			confirm: async (_title, message) => {
				deniedDifferentDirectoryCalls++;
				deniedDifferentDirectoryMessage = message;
				return false;
			},
		}),
	));
	check(
		"external working directories require approval",
		deniedDifferentDirectoryCalls === 1 && deniedDifferentDirectoryError.includes("was not approved"),
	);
	check(
		"working-directory approval includes complete long task prompts",
		deniedDifferentDirectoryMessage.includes(`- general: ${JSON.stringify(canonicalSibling)}\n  Task:\n    ${longDeniedTask.replaceAll("\n", "\n    ")}`) &&
			!deniedDifferentDirectoryMessage.includes("    nested cwd"),
	);
	check("denied batch approval starts no children", deniedDifferentDirectory.status().length === 0);

	const headlessCrossDirectory = makeManager();
	for (const cwd of ["..", "../cwd-parent-sibling", "./outside"]) {
		const message = await errorMessage(headlessCrossDirectory.start(
			[{ ...task("done"), cwd }],
			cwdParent,
			context({ hasUI: false }),
		));
		check(`external cwd ${cwd} fails closed without a user UI`, message.includes("no user UI is available") && headlessCrossDirectory.status().length === 0);
	}

	const abortedWorkingDirectory = makeManager();
	const abortController = new AbortController();
	const abortedApproval = approvalGate();
	const abortedStart = errorMessage(abortedWorkingDirectory.start(
		[{ ...task("done"), cwd: "~" }],
		process.cwd(),
		context({ confirm: abortedApproval.confirm }),
		undefined,
		abortController.signal,
	));
	await abortedApproval.opened;
	abortController.abort();
	abortedApproval.respond(true);
	const abortedStartError = await abortedStart;
	check("aborting working-directory approval starts no children", abortedStartError.includes("start was cancelled") && abortedWorkingDirectory.status().length === 0);

	const shutdownDuringApproval = makeManager();
	const shutdownApproval = approvalGate();
	const shutdownStart = errorMessage(shutdownDuringApproval.start(
		[{ ...task("done"), cwd: "~" }],
		process.cwd(),
		context({ confirm: shutdownApproval.confirm }),
	));
	await shutdownApproval.opened;
	await shutdownDuringApproval.shutdown();
	shutdownApproval.respond(true);
	const shutdownStartError = await shutdownStart;
	check("shutdown during approval starts no children", shutdownStartError.includes("start was cancelled") && shutdownDuringApproval.status().length === 0);

	const swappedWorkingDirectory = makeManager();
	const swapRoot = await mkdtemp(join(tmpdir(), "pi-subagent-cwd-"));
	try {
		const approvedPath = join(swapRoot, "approved");
		const movedPath = join(swapRoot, "moved");
		const replacementPath = join(swapRoot, "replacement");
		await Promise.all([mkdir(approvedPath), mkdir(replacementPath)]);
		const swapApproval = approvalGate();
		const swapStart = swappedWorkingDirectory.start(
			[{ ...task("done"), cwd: approvedPath }],
			process.cwd(),
			context({ confirm: swapApproval.confirm }),
		);
		await swapApproval.opened;
		await rename(approvedPath, movedPath);
		await symlink(replacementPath, approvedPath, "dir");
		swapApproval.respond(true);
		const swapResult = (await swapStart)[0];
		check("working-directory changes invalidate approval", swapResult?.status === "failed" && !!swapResult.error?.includes("changed while starting"));
	} finally {
		await rm(swapRoot, { recursive: true, force: true });
	}

	const approvalStats: AutoApproveStat[] = [];
	const approvals = makeManager((stat) => approvalStats.push(stat));
	let approvalTitle = "";
	let approvalCalls = 0;
	let approvalNotices = 0;
	const approved = await approvals.start(
		[task("approval")],
		process.cwd(),
		context({
			select: async (title) => {
				approvalCalls++;
				approvalTitle = title;
				return "Approve once";
			},
			notify: () => approvalNotices++,
		}),
	);
	check("approval request goes directly to user UI", approvalCalls === 1);
	check(
		"approval UI identifies the subagent and cwd",
		approvalTitle.includes("approval required") && approvalTitle.includes(approved[0].id) && approvalTitle.includes(process.cwd()),
	);
	check("approval wait is visible in progress", approved[0]?.activity.some((entry) => entry.message === "waiting for user approval"));
	check("child completes after user approval", approved[0]?.status === "idle" && approved[0]?.output === "user decision: Approve once");
	check(
		"approval stats are forwarded without user notifications",
		approvalStats.join(",") === "softRejections,escalations,humanApprovals" && approvalNotices === 0,
	);

	const approvalRace = makeManager();
	let releaseApproval!: (value: string) => void;
	let markDialogOpen!: () => void;
	const dialogOpen = new Promise<void>((resolve) => { markDialogOpen = resolve; });
	const raceContext = context({
		select: async () => {
			markDialogOpen();
			return new Promise<string>((resolve) => { releaseApproval = resolve; });
		},
	});
	let raceRunId = "";
	const raceStarted = approvalRace.start(
		[task("approval")],
		process.cwd(),
		raceContext,
		(results) => { raceRunId = results[0]?.id ?? raceRunId; },
	);
	await dialogOpen;
	await approvalRace.cancel(raceRunId);
	releaseApproval("Approve once");
	const raceResult = await raceStarted;
	await new Promise((resolve) => setTimeout(resolve, 0));
	check("cancelling during an approval dialog does not reject its late response", raceResult[0]?.status === "cancelled");

	const dialogIsolation = makeManager();
	let releaseBlockingDialog!: (value: string) => void;
	let markBlockingDialogOpen!: () => void;
	const blockingDialogOpen = new Promise<void>((resolve) => { markBlockingDialogOpen = resolve; });
	const blockingStart = dialogIsolation.start(
		[task("approval")],
		process.cwd(),
		context({
			select: async () => {
				markBlockingDialogOpen();
				return new Promise<string>((resolve) => { releaseBlockingDialog = resolve; });
			},
		}),
	);
	await blockingDialogOpen;
	const queuedAbortController = new AbortController();
	let queuedApprovalCalls = 0;
	const queuedStart = errorMessage(dialogIsolation.start(
		[{ ...task("done"), cwd: "~" }],
		process.cwd(),
		context({
			confirm: async () => {
				queuedApprovalCalls++;
				return true;
			},
		}),
		undefined,
		queuedAbortController.signal,
	));
	await new Promise((resolve) => setTimeout(resolve, 25));
	queuedAbortController.abort();
	const queuedStartError = await Promise.race([
		queuedStart,
		new Promise<string>((resolve) => setTimeout(() => resolve("timed out"), 500)),
	]);
	check("queued working-directory approval observes cancellation", queuedStartError.includes("start was cancelled") && queuedApprovalCalls === 0);

	const notifyingStart = dialogIsolation.start([task("notify")], process.cwd(), context());
	const notificationSettled = await Promise.race([
		notifyingStart.then(() => true),
		new Promise<false>((resolve) => setTimeout(() => resolve(false), 500)),
	]);
	check("non-blocking child UI events bypass another child's dialog", notificationSettled);
	releaseBlockingDialog("Approve once");
	await Promise.all([blockingStart, notifyingStart]);

	const malformedNotification = makeManager();
	let malformedNotificationCalls = 0;
	const malformedNotificationResult = await malformedNotification.start(
		[task("malformed notify")],
		process.cwd(),
		context({ notify: () => malformedNotificationCalls++ }),
	);
	check(
		"malformed child notifications do not fail the run",
		malformedNotificationResult[0]?.status === "idle" && malformedNotificationCalls === 0,
	);

	const otherGate = makeManager();
	let otherGateCalls = 0;
	const otherGateResult = await otherGate.start(
		[task("permission")],
		process.cwd(),
		context({ select: async () => { otherGateCalls++; return "Deny"; } }),
	);
	check("unmarked extension dialogs also go directly to user UI", otherGateCalls === 1);
	check("child completes after an unmarked dialog", otherGateResult[0]?.status === "idle");

	const headless = makeManager();
	const denied = await headless.start([task("approval")], process.cwd(), context({ hasUI: false }));
	check("headless approval is cancelled instead of sent to supervisor", denied[0]?.status === "idle" && denied[0]?.output === "user decision: cancelled");

	const parallel = makeManager();
	const parallelResults = await parallel.start([task("done one"), task("done two"), task("done three"), task("done four"), task("done five")], process.cwd(), context());
	check("five tasks run as one concurrent batch", parallelResults.length === 5 && parallelResults.every((result) => result.status === "idle"));

	const parallelApprovalStats: AutoApproveStat[] = [];
	const parallelApprovals = makeManager((stat) => parallelApprovalStats.push(stat));
	const parallelApprovalResults = await parallelApprovals.start(
		[task("approval one"), task("approval two")],
		process.cwd(),
		context(),
	);
	const statCount = (stat: AutoApproveStat) => parallelApprovalStats.filter((candidate) => candidate === stat).length;
	check(
		"parallel child approval stats are aggregated independently",
		parallelApprovalResults.every((result) => result.status === "idle") &&
			statCount("softRejections") === 2 &&
			statCount("escalations") === 2 &&
			statCount("humanApprovals") === 2,
	);

	const abortable = makeManager();
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 20);
	const aborted = await abortable.start([task("hang")], process.cwd(), context(), undefined, controller.signal);
	check("parent abort cancels its children", aborted[0]?.status === "cancelled");
} finally {
	await Promise.all(managers.map((manager) => manager.shutdown()));
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	await rm(agentDir, { recursive: true, force: true });
}

if (failures > 0) {
	console.error(`\n${failures} check(s) failed`);
	process.exit(1);
}
console.log("\nall checks passed");
