import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	SessionManager, type AgentBeforeSettleEvent, type BoundaryResult, type ExtensionAPI, type ExtensionContext,
	type ExtensionToolContext, type MessageRenderer, type Theme, type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { BASH_INTERRUPTION_TYPE } from "./bash/history.ts";
import { bashOutcomeType } from "./bash/render.ts";
import { SubagentCoordinator, SUBAGENT_NOTIFICATION_TYPE } from "./coordinator.ts";
import { emptyUsage, SubagentManager, type SubagentSnapshot } from "./subagents/manager.ts";
import { registerOutcomeRenderer } from "./subagents/outcome.ts";
import { SUBAGENT_USAGE_ENTRY } from "./subagents/state.ts";

const usage = { ...emptyUsage(), cacheWrite: 3, cost: { ...emptyUsage().cost, cacheWrite: 0.001 } };
const initial: SubagentSnapshot = {
	id: "child", taskNumber: 1, task: "work", cwd: "/", model: "test/mock",
	status: "running", phase: "working", startedAt: 1, updatedAt: 1, activity: [], usage, totalUsage: usage,
};
const finished: SubagentSnapshot = { ...initial, status: "idle", output: "Result", phase: "idle" };
const boundary: AgentBeforeSettleEvent = {
	type: "agent_before_settle", outcome: "completed", entries: [], continue: false,
	context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: false },
};

class Manager extends SubagentManager {
	current: SubagentSnapshot[] = [];
	cancelled: string[] = [];
	override status() { return this.current; }
	override activeCount() { return this.current.filter((child) => child.status === "running").length; }
	override async cancel(id?: string) {
		assert.ok(id);
		this.cancelled.push(id);
		this.current = this.current.filter((child) => child.id !== id);
		return [];
	}
}

function harness(session = SessionManager.inMemory("/")) {
	const runtime = { idle: false, failUsage: undefined as "before" | "after" | undefined, signal: new AbortController() };
	const errors: string[] = [];
	const sent: Array<Parameters<ExtensionAPI["sendMessage"]>[0]> = [];
	const jobsChanged = new EventEmitter();
	const ctx: ExtensionContext = {
		mode: "rpc", sessionManager: session, isIdle: () => runtime.idle, hasUI: true, hasPendingMessages: () => false,
		get signal() { return runtime.signal.signal; },
		ui: { notify: (message) => { errors.push(message); } } as ExtensionContext["ui"],
		cwd: "/", modelRegistry: {} as ExtensionContext["modelRegistry"], model: undefined, scopedModels: [],
		isProjectTrusted: () => true, abort: () => runtime.signal.abort(), shutdown: () => {}, compact: () => {},
		getContextUsage: () => undefined, getSystemPrompt: () => "",
	};
	const pi: Pick<ExtensionAPI, "appendEntry" | "appendUsage" | "sendMessage"> = {
		appendEntry: (type, data) => { session.appendCustomEntry(type, data); },
		appendUsage: ({ kind, provider, model, usage, note }) => {
			assert.ok(session.getEntries().some((entry) => entry.type === "custom" && entry.customType === SUBAGENT_USAGE_ENTRY),
				"journal precedes native append");
			if (runtime.failUsage === "before") throw new Error("before append");
			session.appendUsage(kind, provider, model, usage, note);
			if (runtime.failUsage === "after") throw new Error("uncertain append");
		},
		sendMessage: (message) => { sent.push(message); },
	};
	const manager = new Manager();
	const coordinator = new SubagentCoordinator(pi as ExtensionAPI, ctx, manager, () => { jobsChanged.emit("change"); });
	const assistant: AssistantMessage = {
		role: "assistant", api: "openai-completions", model: "mock", provider: "test", timestamp: 1, usage: emptyUsage(),
		stopReason: "toolUse", content: [{ type: "toolCall", id: "dispatch", name: "subagent", arguments: {} }],
	};
	function register(snapshot = initial) {
		const id = session.appendMessage(assistant);
		manager.current = [snapshot];
		coordinator.onTaskStart(snapshot, "dispatch");
		return id;
	}
	function ack(isError = false) {
		return session.appendMessage({ role: "toolResult", toolCallId: "dispatch", toolName: "subagent", content: [], isError, timestamp: 2 });
	}
	function finish(snapshot = finished, delta = usage) {
		manager.current = [snapshot];
		coordinator.onTaskEnd(snapshot, delta);
		coordinator.onStateChange([]); // Outcomes do not depend on retained children.
	}
	function turn(messageEntryId: string, toolResultEntryIds: string[] = []): TurnEndEvent {
		return { ...boundary, type: "turn_end", turnIndex: 0, message: assistant, messageEntryId, toolResultEntryIds, toolResults: [] };
	}
	function commit(result: BoundaryResult | undefined) {
		const draft = result?.entries?.find((entry) => entry.type === "custom_message");
		assert.ok(draft?.type === "custom_message");
		session.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
		return draft;
	}
	function bash(command: string, nested = false) {
		const name = nested ? "script" : "bash";
		const id = session.appendMessage({ ...assistant, content: [{ type: "toolCall", id: "shell", name, arguments: {} }] });
		const callId = nested ? "shell/1" : "shell";
		const job = coordinator.jobs.start({ command, timeout: 5 }, callId, ctx as ExtensionToolContext, {});
		const receipt = (isError = false, details: { jobId?: string } | undefined = nested ? undefined : { jobId: job.id }) => session.appendMessage({
			role: "toolResult", toolCallId: "shell", toolName: name, content: [], timestamp: 2, details,
			nestedCalls: nested ? { complete: true, calls: [{ id: callId, name: "bash", status: "ok" }] } : undefined,
			isError,
		});
		return { id, job, receipt };
	}
	async function waitForBash() {
		const signal = AbortSignal.timeout(4000);
		while (coordinator.jobs.activeCount()) await once(jobsChanged, "change", { signal });
	}
	return { ack, assistant, bash, coordinator, commit, ctx, errors, finish, manager, register, runtime, sent, session, turn, waitForBash };
}

// A discarded draft or queue entry is not proof of delivery. A persisted one is.
{
	const h = harness();
	const id = h.register();
	h.finish({ ...finished, status: "failed", failureKind: "aborted", error: "Child aborted" });
	h.runtime.idle = true;
	await tick();
	assert.equal(h.sent.length, 0, "fast failure cannot overtake the acknowledgment");
	h.runtime.idle = false;
	const ack = h.ack();
	const draft = await h.coordinator.turnEnd(h.turn(id, [ack]), h.ctx);
	assert.equal(draft?.continue, true);
	assert.equal(draft?.entries?.[0]?.type, "custom_message");
	const retried = h.coordinator.beforeSettle(boundary, h.ctx);
	assert.deepEqual(retried, draft);
	assert.equal(h.coordinator.widgetTasks().runs[0]?.phase, "pending delivery");
	const recorded = h.commit(retried);
	assert.match(String(recorded.content), /child · task 1 failed\s+Child aborted/);
	assert.equal(recorded.customType, SUBAGENT_NOTIFICATION_TYPE);
	const resumed = harness(h.session);
	resumed.runtime.idle = true;
	resumed.coordinator.restore();
	await tick();
	assert.equal(resumed.sent.length, 0);
	assert.deepEqual(resumed.coordinator.widgetTasks().runs, []);
	console.log("  ok  acknowledgment gates fast failure and only recorded delivery survives restore");
}

{
	const h = harness();
	h.register();
	h.ack();
	const output = "報告 🔎\n\n---\n\n" + "second line\n".repeat(120) + "unclipped tail";
	h.finish({ ...finished, output, sessionFile: "/sessions/child.jsonl", taskEndedAt: 3_001, updatedAt: 10_001, usage: {
		...usage, totalTokens: 17, cost: { ...usage.cost, total: 0.012 },
	} });
	const vibe = { ...initial, id: "vibe-child", backend: "vibe", model: "vibe/mistral-large-4-0", cwd: "/review" } as const;
	h.register(vibe);
	h.ack();
	h.finish({
		...vibe, status: "failed", phase: "task failed", error: "Vibe stopped", recoverable: true,
		activity: [{ at: 1, message: "running PRIVATE ACP title" }, { at: 2, message: "waiting for user approval" }],
		failureKind: "process", updatedAt: 2, totalUsage: { ...usage, totalTokens: 99 },
	});

	const restored = harness(h.session);
	restored.coordinator.restore();
	const draft = restored.commit(restored.coordinator.beforeSettle(boundary, restored.ctx));
	const message: Parameters<MessageRenderer>[0] = { ...JSON.parse(JSON.stringify(draft)), role: "custom", timestamp: 0 };
	assert.ok(typeof message.content === "string");
	assert.doesNotMatch(JSON.stringify(message.details), /second line|Vibe stopped|PRIVATE ACP title/);
	assert.match(message.content, /^Subagent child · task 1 finished\n\n報告 🔎\n\n---\n\nsecond line/);
	assert.match(message.content, /\[Subagent output truncated\.\].*\n\nSee subagent_status/);
	assert.match(message.content, /---\n\nSubagent vibe-child · task 1 failed\n\nVibe stopped\n\nSee subagent_status/);
	assert.ok(h.session.getEntries().some((entry) => entry.type === "usage" && entry.provider === "subagent" && entry.model === vibe.model));
	assert.doesNotMatch(message.content, /unclipped tail|waiting for user approval/);

	let renderer: MessageRenderer | undefined;
	registerOutcomeRenderer({ registerMessageRenderer: (type: string, callback: MessageRenderer) => {
		assert.equal(type, SUBAGENT_NOTIFICATION_TYPE);
		renderer = callback;
	} } as ExtensionAPI);
	assert.ok(renderer);
	const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme;
	const options = { outputPad: 1, keyText: () => "", keyHint: () => "", expanded: false };
	const compact = renderer(message, options, theme)?.render(88).join("\n") ?? "";
	assert.match(compact, /✓ Subagent child · task #1 · 3s · \$0\.012 · 17 tokens/);
	assert.match(compact, /報告 🔎[\s\S]+✗ Subagent vibe-child · task #1[\s\S]+Vibe stopped/);
	assert.doesNotMatch(compact, /Working directory|waiting for user approval|\[Subagent output truncated\.\]/);
	const expanded = renderer(message, { ...options, expanded: true }, theme)?.render(88).join("\n") ?? "";
	assert.match(expanded, /\[Subagent output truncated\.\][\s\S]+\/sessions\/child\.jsonl[\s\S]+99 lifetime[\s\S]+\/review[\s\S]+waiting for user approval/);
	assert.equal(renderer({ ...message, details: { taskIds: ["legacy"] } }, options, theme), undefined);
	console.log("  ok  restored batches render final outcomes from existing bounded content and safe metadata");
}

{
	const h = harness();
	const id = h.register();
	const ack = h.ack(true);
	assert.equal(await h.coordinator.turnEnd(h.turn(id, [ack]), h.ctx), undefined);
	assert.deepEqual(h.manager.cancelled, [initial.id]);
	h.finish(); // A cleanup completion cannot revive an unacknowledged dispatch.
	h.runtime.idle = true;
	await tick();
	assert.equal(h.sent.length, 0);
	console.log("  ok  a failed acknowledgment cancels the orphan and suppresses its outcome");
}

{
	const h = harness();
	const id = h.register();
	h.ack();
	h.runtime.failUsage = "before";
	h.finish({ ...finished, output: "Pending on its own branch" });
	const originalLeaf = h.session.getLeafId();
	assert.ok(originalLeaf);
	h.coordinator.beforeShutdown();
	h.coordinator.afterShutdown();

	h.session.branch(id); // The sibling branch has neither the outcome nor its acknowledgment.
	const sibling = harness(h.session);
	sibling.runtime.idle = true;
	sibling.runtime.failUsage = "after";
	sibling.coordinator.restore();
	await tick();
	assert.equal(sibling.sent.length, 0);
	assert.match(sibling.errors.join("\n"), /uncertain append/);
	assert.match(h.errors.join("\n"), /before append/);

	h.session.branch(originalLeaf);
	const original = harness(h.session);
	original.runtime.idle = true;
	original.coordinator.restore();
	assert.equal(original.sent.length, 0, "restore wakeup is deferred");
	await tick();
	assert.match(String(original.sent[0]?.content), /Pending on its own branch/);
	// No recorded message: the queued wakeup was discarded before delivery.
	original.coordinator.beforeShutdown();
	original.coordinator.afterShutdown();
	const busy = harness(h.session);
	busy.coordinator.restore();
	const promptId = h.session.appendMessage({ role: "user", content: "New prompt", timestamp: 3 });
	await tick();
	assert.equal(busy.sent.length, 0, "a startup prompt takes precedence over a restored wakeup");
	const outcome = busy.commit(busy.coordinator.beforeSettle(boundary, busy.ctx));
	assert.match(String(outcome.content), /Pending on its own branch/);
	assert.ok(h.session.getBranch().some((entry) => entry.id === promptId));
	const native = h.session.getEntries().filter((entry) => entry.type === "usage");
	assert.equal(native.length, 1, "an uncertain native append on a sibling branch is not charged again");
	assert.equal(native[0]?.model, initial.model);
	assert.deepEqual(native[0]?.usage, usage, "usage records preserve component fields even without aggregate totals");
	console.log("  ok  failed usage retries across branches without replaying or double-accounting outcomes");
}

{
	const h = harness();
	h.ctx.mode = "json";
	h.register();
	h.ack();
	const message: AssistantMessage = { ...h.assistant, stopReason: "stop", content: [] };
	const waiting = h.coordinator.turnEnd({ ...h.turn(h.session.appendMessage(message)), message }, h.ctx);
	let resolved = false;
	void waiting.then(() => { resolved = true; });
	await tick();
	assert.equal(resolved, false);
	h.coordinator.beforeShutdown();
	assert.equal(await waiting, undefined);
	h.finish({ ...finished, failureKind: "aborted" });
	h.coordinator.afterShutdown();
	assert.equal(h.session.getEntries().filter((entry) => entry.type === "usage").length, 1);
	assert.equal(h.sent.length, 0);
	console.log("  ok  fencing releases a one-shot wait while shutdown usage still flushes");
}

{
	const h = harness();
	const { id, receipt } = h.bash("printf bash-ready", true);
	h.runtime.idle = true;
	await h.waitForBash();
	await tick();
	assert.equal(h.sent.length, 0, "fast Bash completion cannot overtake the outer receipt");

	h.runtime.idle = false;
	const result = await h.coordinator.turnEnd(h.turn(id, [receipt()]), h.ctx);
	assert.equal(h.coordinator.widgetTasks().jobs[0]?.status, "completed");
	const draft = h.commit(result);
	assert.equal(result?.continue, true);
	assert.equal(draft.customType, bashOutcomeType);
	assert.match(String(draft.content), /bash-ready/);
	assert.equal(h.coordinator.beforeSettle(boundary, h.ctx), undefined, "recorded delivery is final");
	assert.deepEqual(h.coordinator.widgetTasks().jobs, []);
	console.log("  ok  nested Bash acknowledgment gates delivery at the busy boundary");
}

{
	const h = harness();
	h.register();
	const sibling = h.ack();
	const { receipt } = h.bash("printf second-outcome");
	receipt();
	h.finish();

	// A later settled handler awaits the Bash completion before Pi starts the deferred wake.
	h.runtime.idle = true;
	h.coordinator.settled({ type: "agent_settled", aborted: false }, h.ctx);
	await h.waitForBash();
	await tick();
	assert.deepEqual(h.sent.map(({ customType }) => customType), [SUBAGENT_NOTIFICATION_TYPE]);

	h.runtime.idle = false;
	const [first] = h.sent;
	h.session.appendCustomMessageEntry(first.customType, first.content, first.display, first.details);
	const second = h.commit(h.coordinator.beforeSettle(boundary, h.ctx));
	assert.equal(second.customType, bashOutcomeType);
	assert.match(String(second.content), /second-outcome/);
	assert.equal(h.coordinator.beforeSettle(boundary, h.ctx), undefined);

	const resumed = harness(h.session);
	resumed.coordinator.restore();
	assert.deepEqual(resumed.coordinator.jobs.status().map(({ output }) => output), ["second-outcome"]);
	assert.equal(resumed.coordinator.beforeSettle(boundary, resumed.ctx), undefined, "restored status does not replay delivery");
	h.session.branch(sibling);
	const other = harness(h.session);
	other.coordinator.restore();
	assert.deepEqual(other.coordinator.jobs.status(), [], "recent jobs stay on their branch");
	console.log("  ok  mixed completions share one deferred idle wake and retain branch-local status");
}

for (const [nested, invalidDetails] of [[true, undefined], [false, { jobId: "wrong-job" }]] as const) {
	const h = harness();
	const { id, job, receipt } = h.bash("sleep 30", nested);
	try {
		assert.equal(await h.coordinator.turnEnd(h.turn(id, [receipt(nested, invalidDetails)]), h.ctx), undefined);
		await h.waitForBash();
		assert.equal(h.coordinator.jobs.status().find((item) => item.id === job.id)?.status, "cancelled");
		h.runtime.idle = true;
		await tick();
		assert.equal(h.sent.length, 0, "a lost receipt suppresses the outcome and its wake");
		const restored = harness(h.session);
		restored.coordinator.restore();
		assert.deepEqual(restored.coordinator.jobs.status(), []);
	} finally {
		await h.coordinator.jobs.shutdown();
	}
	console.log(`  ok  ${nested ? "an unsuccessful outer receipt" : "a mismatched direct receipt"} cancels its Bash job`);
}

{
	const h = harness();
	const { job, receipt } = h.bash("sleep 30");
	receipt();
	h.coordinator.beforeShutdown();
	await h.coordinator.jobs.shutdown();
	h.coordinator.afterShutdown();

	const restored = harness(h.session);
	restored.coordinator.restore();
	const [status] = restored.coordinator.jobs.status();
	assert.equal(status?.id, job.id);
	assert.equal(status.status, "cancelled");
	assert.match(status.output, /Interrupted on session restore/);
	assert.equal(restored.coordinator.jobs.activeCount(), 0);
	assert.deepEqual(restored.sent.map(({ customType }) => customType), [BASH_INTERRUPTION_TYPE]);
	console.log("  ok  interrupted Bash jobs restore as cancelled alongside the interruption notice");
}

{
	const h = harness();
	h.ctx.mode = "json";
	const { receipt } = h.bash("sleep 30");
	try {
		receipt();
		const message: AssistantMessage = { ...h.assistant, stopReason: "stop", content: [] };
		let resolved = false;
		const waiting = h.coordinator.turnEnd({ ...h.turn(h.session.appendMessage(message)), message }, h.ctx)
			.then((result) => { resolved = true; return result; });
		await tick();
		assert.equal(resolved, false, "Bash alone keeps a one-shot run open");
		h.runtime.signal.abort();
		assert.equal(await waiting, undefined);
		h.runtime.idle = true;
		await h.coordinator.jobs.cancel();
		await tick();
		assert.equal(h.sent.length, 0);
	} finally {
		await h.coordinator.jobs.shutdown();
	}
	console.log("  ok  one-shot waits for Bash alone and abort releases the wait without a wake");
}
