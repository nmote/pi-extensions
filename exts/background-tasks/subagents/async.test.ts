import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	createAssistantMessageEventStream, type AssistantMessage, type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager,
	type AgentSession, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import autonomous from "../../autonomous/index.ts";
import { associatedItem, ASSOCIATION_ENTRY } from "../../backlog/association.ts";
import backlog from "../../backlog/index.ts";
import { BacklogStore, formatItem } from "../../backlog/store.ts";
import { mutateTask } from "../../backlog/task.ts";
import { sendMessage } from "../../backlog/threads.ts";
import { registerSubagents } from "../index.ts";

const fixture = fileURLToPath(new URL("./fixtures/fake-rpc-child.mjs", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "pi-subagent-async-"));
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalBacklog = process.env.PI_BACKLOG_DIR;
process.env.PI_BACKLOG_DIR = root;
process.env.PI_CODING_AGENT_DIR = root;

type Request = TranscriptContext["messages"];
type Reply = AssistantMessage["content"];
const text = (value: string): Reply => [{ type: "text", text: value }];
const call = (id: string, name: string, args: Extract<Reply[number], { type: "toolCall" }>["arguments"]): Reply[number] => ({
	type: "toolCall", id, name, arguments: args,
});
const contentText = (content: string | Array<{ type: string; text?: string }>) =>
	typeof content === "string" ? content : content.map((block) => block.type === "text" ? block.text : "").join("");
const hasLine = (content: Parameters<typeof contentText>[0], line: string) => contentText(content).split("\n").includes(line);
const sees = (request: Request, line: string) => request.some((message) =>
	message.role === "user" && hasLine(message.content, line));

async function until(predicate: () => boolean, what: string): Promise<void> {
	const end = Date.now() + 5_000;
	while (!predicate()) {
		assert.ok(Date.now() < end, `Timed out waiting for ${what}`);
		await delay(10);
	}
}

async function settled(promise: Promise<unknown>, what: string): Promise<void> {
	let done = false;
	const completion = promise.finally(() => { done = true; });
	// Observe errors immediately, including while the deadline check is polling.
	void completion.catch(() => {});
	await until(() => done, what);
	await completion;
}

async function inSession(
	mode: "rpc" | "json" | "tui",
	respond: (request: Request, number: number) => Reply | Error,
	run: (session: AgentSession, requests: Request[]) => Promise<void>,
	extra?: (pi: ExtensionAPI) => void,
	select?: () => Promise<string | undefined>,
) {
	const requests: Request[] = [];
	const errors: unknown[] = [];
	const settingsManager = SettingsManager.inMemory();
	const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
	const resourceLoader = new DefaultResourceLoader({
		cwd: root, agentDir: root, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true,
		noPromptTemplates: true, noThemes: true,
		extensionFactories: [(pi) => {
			pi.registerProvider("fixture", {
				api: "subagent-async-test", baseUrl: "http://127.0.0.1", apiKey: "test",
				models: [{ id: "mock", name: "Mock", input: ["text"], reasoning: false,
					contextWindow: 100_000, maxTokens: 1_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
				streamSimple(model, { messages }) {
					const request = structuredClone(messages);
					requests.push(request);
					const reply = respond(request, requests.length);
					const content = reply instanceof Error ? [] : reply;
					const stopReason = content.some((block) => block.type === "toolCall") ? "toolUse" : "stop";
					const message: AssistantMessage = {
						role: "assistant", provider: model.provider, model: model.id, api: model.api,
						content, stopReason, timestamp: Date.now(),
						usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					};
					const stream = createAssistantMessageEventStream();
					if (reply instanceof Error) {
						stream.push({ type: "error", reason: "error",
							error: { ...message, stopReason: "error", errorMessage: reply.message } });
					} else {
						stream.push({ type: "done", reason: stopReason, message });
					}
					stream.end();
					return stream;
				},
			});
			extra?.(pi);
			const script = process.argv[1];
			try {
				process.argv[1] = fixture;
				registerSubagents(pi, null);
			} finally {
				process.argv[1] = script;
			}
		}],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: root, agentDir: root, modelRuntime, settingsManager, resourceLoader,
		sessionManager: SessionManager.inMemory(root), noTools: "builtin",
	});
	try {
		if (select || mode === "tui") initTheme("dark");
		await session.bindExtensions({
			mode, onError: (error) => errors.push(error),
			uiContext: select && { ...session.extensionRunner.getUIContext(), select },
		});
		const model = modelRuntime.getModel("fixture", "mock");
		assert.ok(model);
		await session.setModel(model);
		await run(session, requests);
		assert.deepEqual(errors, []);
	} finally {
		await session.abort();
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
}

function withAutonomy(pi: ExtensionAPI) {
	backlog(pi);
	autonomous(pi);
}

async function associate(session: AgentSession) {
	initTheme("dark");
	if (!session.extensionRunner.hasUI()) session.extensionRunner.setUIContext(session.extensionRunner.getUIContext(), "rpc");
	await session.prompt("/backlog abc123");
	assert.equal(associatedItem(session.sessionManager), "abc123");
}

function acknowledgedChild(request: Request, index: number): string {
	const result = request.find((message) => message.role === "toolResult" && message.toolCallId === "dispatch");
	assert.ok(result?.role === "toolResult" && !result.isError, "dispatch acknowledgment is in model context");
	const details = result.details as { results?: Array<{ id: string }> } | undefined;
	const id = details?.results?.[index]?.id;
	assert.ok(id, "dispatch acknowledgment identifies the child");
	return id;
}

const subagentUsage = (session: AgentSession) => session.sessionManager.getEntries().flatMap((entry) =>
	entry.type === "usage" && entry.kind === "subagent" ? [entry.usage.totalTokens] : []);

try {
	const store = new BacklogStore(root);
	const objective = (status: "open" | "done") => store.commit(new Map([["abc123", formatItem({
		id: "abc123", title: "Test", status, repos: [root], created: "today", updated: "today", body: "",
	})]]), []);
	await objective("open");
	const writer = new BacklogStore(root);
	await mutateTask(writer, "abc123", item => { item.assignedTo = "bakery"; });
	let waits: string[] = [];
	const reply = (index: number, text: string) => mutateTask(writer, "abc123", (item, snapshot) => {
		const thread = item.bakery!.threads![index]!;
		sendMessage(snapshot, item.id, thread.participants![1], text, thread.id);
		return thread.id;
	});
	let busyThread = "";
	await inSession("tui", (_, number) => number === 1 ? [call("steer", "backlog", {
		operations: ["First?", "Second?"].map(text => ({ action: "message", id: "abc123", text, needsReply: true })),
	})] : text("Received"), async (session, requests) => {
		await session.prompt("Ask Bakery");
		assert.equal(requests.length, 2);
		assert.ok(sees(requests[1]!, `Bakery reply · abc123 · threadId: ${busyThread}`));
		assert.ok(sees(requests[1]!, "Busy reply"));
		const idleThread = await reply(1, "Idle reply");
		await until(() => requests.length === 3 && !session.isStreaming, "idle Bakery wake");
		assert.ok(sees(requests[2]!, `Bakery reply · abc123 · threadId: ${idleThread}`));
		assert.ok(sees(requests[2]!, "Idle reply"));
		assert.deepEqual(waits, []);
	}, pi => {
		backlog(pi);
		pi.events.on("backlog:waiting", rows => { waits = rows as string[]; });
		pi.on("tool_result", async event => {
			if (event.toolCallId !== "steer" || event.isError) return;
			busyThread = await reply(0, "Busy reply");
			await until(() => waits.length === 1, "queued Bakery reply");
		});
	});
	console.log("  ok  Bakery replies steer a busy session and wake an idle one");
	await objective("open");
	await inSession("rpc", () => text("Unexpected turn"), async (session) => {
		const notifications: string[] = [];
		session.extensionRunner.setUIContext({
			...session.extensionRunner.getUIContext(),
			notify(message) { notifications.push(message); },
		}, "rpc");
		await session.prompt("/autonomous");
		assert.match(notifications.at(-1)!, /\/backlog/);
		await associate(session);
		await session.prompt("/autonomous abc123");
		assert.match(notifications.at(-1)!, /no arguments/);
		assert.ok(!session.sessionManager.getEntries().some(e => e.type === "custom" && e.customType === "autonomous"));
		await session.prompt("/autonomous");
		await session.prompt("/backlog clear");
		assert.match(notifications.at(-1)!, /\/pause/);
		assert.equal(associatedItem(session.sessionManager), "abc123");
		// A stale persisted objective must not survive a reload.
		session.sessionManager.appendCustomEntry(ASSOCIATION_ENTRY, { id: "def456", sessionId: session.sessionManager.getSessionId() });
		await session.reload();
		const last = session.sessionManager.getBranch().reverse().find(e => e.type === "custom" && e.customType === "autonomous");
		assert.ok(last?.type === "custom");
		assert.deepEqual(last.data, { id: "abc123", stopped: "backlog association changed" });
	}, withAutonomy);
	console.log("  ok  autonomy requires an association and guards it while armed");

	for (const reason of ["two consecutive provider errors", "interrupted"]) {
		const interrupt = reason === "interrupted";
		const expected = interrupt ? 2 : 4;
		await inSession("rpc", (_, number) => {
			if (number === 2 || number === 5) return text("Progress summary");
			return new Error(number === 4 ? "Monthly usage limit reached" : "Policy rejection");
		}, async (session, requests) => {
			await associate(session);
			let footer: string | undefined;
			session.extensionRunner.setUIContext({
				...session.extensionRunner.getUIContext(),
				setStatus(key, value) { if (key === "autonomous") footer = value; },
			});
			await session.prompt("/autonomous");
			await settled(session.prompt("Start"), `autonomy stop: ${reason}`);
			assert.equal(requests.length, expected);
			for (const request of requests.slice(1)) {
				const last = request.at(-1);
				assert.ok(last?.role === "user" && /abc123.*suspend/.test(contentText(last.content)));
			}
			if (!interrupt) {
				await session.sendCustomMessage({ customType: "result", content: "Late result", display: true }, { triggerTurn: true });
				assert.equal(requests.length, expected + 1, "a late result does not restart nudges");
			}
			assert.equal(footer, interrupt ? undefined : "Autonomy aborted");
			const last = session.sessionManager.getBranch().reverse().find((entry) =>
				entry.type === "custom" && entry.customType === "autonomous");
			assert.ok(last?.type === "custom");
			assert.deepEqual(last.data, { id: "abc123", stopped: reason, ...(!interrupt && { errorLimit: true }) });
			assert.ok(!session.getActiveToolNames().includes("suspend"));
		}, (pi) => {
			withAutonomy(pi);
			let turns = 0;
			pi.on("turn_end", (_, ctx) => {
				turns++;
				// Bound the loop even if autonomy incorrectly nudges again.
				if (turns > expected + 1 || (turns === 2 && interrupt)) ctx.abort();
			});
		});
	}
	console.log("  ok  autonomy resets after success and stops on consecutive errors or interruption");

	await inSession("rpc", () => new Error("Policy rejection"), async (session, requests) => {
		await associate(session);
		await session.prompt("/autonomous");
		await settled(session.prompt("Start"), "abort during the second error boundary");
		assert.equal(requests.length, 2);
		const last = session.sessionManager.getBranch().reverse().find((entry) =>
			entry.type === "custom" && entry.customType === "autonomous");
		assert.ok(last?.type === "custom");
		assert.deepEqual(last.data, { id: "abc123", stopped: "interrupted" });
	}, (pi) => {
		withAutonomy(pi);
		let boundaries = 0;
		pi.on("agent_before_settle", (_, ctx) => { if (++boundaries === 2) ctx.abort(); });
	});
	console.log("  ok  an abort during settlement takes precedence over the error limit");

	let decide!: (choice: string) => void;
	await inSession("rpc", (_, number) => {
		if (number === 1) return [call("dispatch", "subagent", { task: "permission", model: "inherit" })];
		if (number === 2) return new Error("Policy rejection");
		if (number === 3) return text("Progress summary");
		if (number === 6) return [call("suspend", "suspend", { reason: "Unexpected retry" })];
		return new Error("Provider failure");
	}, async (session, requests) => {
		await associate(session);
		await session.prompt("/autonomous");
		await settled(session.prompt("Delegate"), "error while waiting for a child");
		await until(() => !!decide, "child dialog");
		assert.equal(requests.length, 2);
		decide("Approve once");
		await until(() => requests.length >= 5 && session.isIdle, "recovery followed by consecutive failures");
		assert.ok(sees(requests[2]!, "user decision: Approve once"));
		assert.equal(requests.length, 5);
		assert.ok(!session.getActiveToolNames().includes("suspend"));
	}, withAutonomy, () => new Promise((resolve) => { decide = resolve; }));
	console.log("  ok  a child result resumes autonomy after an error without a duplicate nudge");

	let completing = false;
	await inSession("rpc", (_, number) => {
		if (number === 2) return [call("dispatch", "subagent", { task: "hang", model: "inherit" })];
		if (number === 5) return [call("suspend", "suspend", { reason: "Need a decision" })];
		return text("Progress summary");
	}, async (session, requests) => {
		await associate(session);
		await session.prompt("/autonomous");
		assert.ok(session.isIdle && requests.length === 0, "arming does not start a turn");
		await session.reload();
		await settled(session.prompt("Prioritize the tests"), "autonomy waiting on a child");
		assert.ok(sees(requests[0]!, "Prioritize the tests"));
		assert.ok(requests[0]!.some((m) => m.role === "user" && /abc123.*suspend/.test(contentText(m.content))));
		assert.equal(requests.length, 3, "one nudge after a summary, none while waiting");
		const nudges = session.sessionManager.getBranch().filter((entry) =>
			entry.type === "custom_message" && entry.customType === "autonomy-nudge" && entry.display);
		assert.equal(nudges.length, 2, "kickoff and continuation are visible in the transcript");
		const nudge = requests[1]!.at(-1);
		assert.ok(nudge?.role === "user");
		assert.match(contentText(nudge.content), /abc123.*suspend/);
		session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
		await session.compact();
		assert.equal(requests.length, 3, "compaction does not wake the waiting agent");
		await settled(session.prompt("Also check the docs"), "new prompt while waiting on a child");
		assert.equal(requests[3]!.filter((m) => m.role === "user" && contentText(m.content).includes("original objective")).length, 1);
		assert.ok(session.getActiveToolNames().includes("suspend"));
		session.extensionRunner.setUIContext(session.extensionRunner.getUIContext(), "rpc");
		await session.prompt("/backlog clear");
		assert.equal(associatedItem(session.sessionManager), "abc123");
		await session.prompt("/pause");
		await session.prompt("/backlog clear");
		assert.equal(associatedItem(session.sessionManager), undefined);
		await session.reload();
		assert.ok(!session.getActiveToolNames().includes("suspend"));
		await associate(session);
		await session.prompt("/autonomous");
		await settled(session.prompt("Resume"), "suspension and final explanation");
		assert.equal(requests.length, 6);
		assert.ok(!session.getActiveToolNames().includes("suspend"));
		completing = true;
		await session.prompt("/autonomous");
		await settled(session.prompt("Finish"), "completed objective");
		assert.equal(requests.length, 7);
		assert.ok(!session.getActiveToolNames().includes("suspend"));
	}, (pi) => {
		withAutonomy(pi);
		pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
			compaction: { summary: "Waiting on a child", firstKeptEntryId, tokensBefore },
		}));
		pi.on("turn_end", async () => { if (completing) await objective("done"); });
	});
	console.log("  ok  autonomy nudges once, yields to a child, and stops on pause, suspension or completion");

	// The hanging sibling must not delay either result. Only real results may wake a one-shot wait.
	const question = "Blocked: Which option, one or two?";
	const followUpOutput = "done";
	const bashOutput = "shell finished";
	let oneShotWaiting = false;
	let continued = false;
	await inSession("json", (request, number) => {
		if (number === 1) return [
			call("dispatch", "subagent", { tasks: [{ task: "hang", model: "inherit" }, { task: "ask", model: "inherit" }] }),
			call("shell", "bash", { command: `echo '${bashOutput}'`, run_in_background: true }),
		];
		if (!continued && sees(request, question)) {
			continued = true;
			return [call("answer", "subagent_continue", { id: acknowledgedChild(request, 1), task: "Choose option two" })];
		}
		return text(continued && sees(request, followUpOutput) && sees(request, bashOutput) ? "follow-up received" : "waiting for results");
	}, async (session, requests) => {
		assert.ok(!session.getActiveToolNames().includes("bash"), "the override respects disabled built-ins");
		session.setActiveToolsByName([...session.getActiveToolNames(), "bash"]);
		let finished = false;
		const prompt = session.prompt("Delegate both tasks").finally(() => { finished = true; });
		void prompt.catch(() => {});
		await until(() => oneShotWaiting, "the continuation outcome with its sibling still hanging");
		const count = requests.length;
		await delay(80);
		assert.equal(finished, false, "a hanging child holds a one-shot invocation open");
		assert.equal(requests.length, count, "waiting does not request another model response");
		await settled(session.abort(), "abort of a one-shot wait");
		await settled(prompt, "prompt after abort");
		assert.equal(requests.length, count, "aborted child does not wake the supervisor");
		const branch = session.sessionManager.getBranch();
		for (const [toolCallId, output] of [["dispatch", question], ["answer", followUpOutput], ["shell", bashOutput]] as const) {
			const ack = branch.findIndex((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === toolCallId);
			const notifications = branch.flatMap((entry, index) =>
				entry.type === "custom_message" && hasLine(entry.content, output) ? [index] : []);
			assert.equal(notifications.length, 1, `one captured outcome for ${toolCallId}`);
			assert.ok(ack >= 0 && notifications[0]! > ack, `outcome follows acknowledgment for ${toolCallId}`);
		}
		assert.deepEqual(subagentUsage(session), [18, 18, 18], "usage includes the question, follow-up, and aborted sibling");
	}, (pi) => pi.on("turn_end", (event) => {
		if (event.message.role === "assistant" && contentText(event.message.content) === "follow-up received") oneShotWaiting = true;
	}));
	console.log("  ok  JSON waits without polling, continues a finished sibling, and aborts");

	await inSession("rpc", (_, number) => number === 1 ? [
		call("dispatch", "subagent", { task: "hang", model: "inherit" }),
		call("shell", "bash", { command: "sleep 30", run_in_background: true }),
	] : text("waiting"), async (session, requests) => {
		session.setActiveToolsByName([...session.getActiveToolNames(), "bash"]);
		await session.prompt("Delegate");
		const count = requests.length;
		await session.reload();
		await session.reload();
		assert.equal(requests.length, count);
		await session.prompt("Check progress");
		for (const heading of ["Interrupted subagent tasks:", "Interrupted Bash jobs:"]) {
			const notices = requests.at(-1)!.filter((message) => message.role === "user" && hasLine(message.content, heading));
			assert.equal(notices.length, 1, heading);
		}
	});
	console.log("  ok  reload adds one interruption notice to the next prompt without waking the parent");

	// Generic RPC permission dialogs let the fixture finish at a controlled instant without sleeps.
	const dialogs: Array<(choice: string) => void> = [];
	let releaseHold!: () => void;
	const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
	let holding = false;
	await inSession("rpc", (request, number) => {
		if (number === 1) return [call("dispatch", "subagent", { task: "permission", model: "inherit" })];
		if (number === 3) return [call("again", "subagent_continue", { id: acknowledgedChild(request, 0), task: "permission" })];
		if (number === 5) return [call("unrelated", "hold", {})];
		return text("ready");
	}, async (session, requests) => {
		try {
			await settled(session.prompt("Delegate an approval task"), "initial RPC settlement");
			await until(() => dialogs.length === 1, "first child dialog");
			assert.equal(requests.length, 2, "RPC prompt settles with a child still working");
			dialogs[0]!("Approve once");
			await until(() => dialogs.length === 2 && session.isIdle, "idle wakeup and continuation");
			assert.equal(requests.length, 4);
			assert.ok(sees(requests[2]!, "user decision: Approve once"), "idle supervisor receives the child outcome without a prompt");

			const prompt = session.prompt("Run an unrelated tool");
			void prompt.catch(() => {});
			await until(() => holding, "unrelated tool execution");
			dialogs[1]!("Deny");
			await until(() => subagentUsage(session).length === 2, "child finalization during an unrelated tool");
			assert.equal(requests.length, 5, "the outcome does not interrupt the running tool");
			releaseHold();
			await settled(prompt, "busy RPC settlement");
			assert.equal(requests.length, 6, "no duplicate outcome turn");
			assert.ok(sees(requests[5]!, "user decision: Deny"), "result is available at the very next model request");
		} finally {
			releaseHold();
			for (const respond of dialogs) respond("Deny");
		}
	}, (pi) => pi.registerTool({
		name: "hold", label: "Hold", description: "Wait for the test to release the tool", parameters: Type.Object({}),
		async execute() {
			holding = true;
			await hold;
			return { content: [{ type: "text", text: "unrelated tool done" }], details: {} };
		},
	}), () => new Promise((resolve) => dialogs.push(resolve)));
	console.log("  ok  RPC wakes idle and delivers to busy supervisors at the next safe boundary");
} finally {
	if (originalBacklog === undefined) delete process.env.PI_BACKLOG_DIR;
	else process.env.PI_BACKLOG_DIR = originalBacklog;
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	await rm(root, { force: true, recursive: true });
}
