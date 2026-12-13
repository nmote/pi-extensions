import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	SessionManager, type AgentBeforeSettleEvent, type BoundaryResult, type ExtensionAPI, type ExtensionContext,
	type MessageRenderer, type Theme, type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { SubagentCoordinator, SUBAGENT_NOTIFICATION_TYPE } from "./coordinator.ts";
import { emptyUsage, SubagentManager, type SubagentSnapshot } from "./manager.ts";
import { registerOutcomeRenderer } from "./outcome.ts";
import { SUBAGENT_USAGE_ENTRY } from "./state.ts";

const usage = { ...emptyUsage(), cacheWrite: 3, cost: { ...emptyUsage().cost, cacheWrite: 0.001 } };
const initial: SubagentSnapshot = {
	id: "child", taskNumber: 1, agent: "general", task: "work", cwd: "/", model: "test/mock",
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
	const coordinator = new SubagentCoordinator(pi as ExtensionAPI, ctx, manager);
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
	return { ack, assistant, coordinator, commit, ctx, errors, finish, manager, register, runtime, sent, session, turn };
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
	const recorded = h.commit(retried);
	assert.match(String(recorded.content), /child · task 1 failed\s+Child aborted/);
	assert.equal(recorded.customType, SUBAGENT_NOTIFICATION_TYPE);
	const resumed = harness(h.session);
	resumed.runtime.idle = true;
	resumed.coordinator.restore();
	await tick();
	assert.equal(resumed.sent.length, 0);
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
	const vibe = { ...initial, id: "vibe-child", backend: "vibe", agent: "reviewer", cwd: "/review" } as const;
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
	assert.match(compact, /✓ general \(child\) · task #1 · 3s · \$0\.012 · 17 tokens/);
	assert.match(compact, /報告 🔎[\s\S]+✗ reviewer \(vibe-child\) · task #1[\s\S]+Vibe stopped/);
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
