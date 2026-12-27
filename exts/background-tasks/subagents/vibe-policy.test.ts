import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Model, ToolResultMessage, Usage, UserMessage } from "@earendil-works/pi-ai";
import {
	AgentSession,
	SessionManager,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionStats,
	type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { getUsageCostBreakdown } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/usage-totals.js";
import { APPROVAL_GUIDANCE_CHANNEL } from "../../shared/approval-guidance.ts";
import { createBestEffortUsageReporter, UsageLifecycle } from "../../shared/background-usage.ts";
import { evaluateVibeCall } from "./vibe-policy.ts";

function sessionStats(session: SessionManager): SessionStats {
	return AgentSession.prototype.getSessionStats.call({
		sessionManager: session,
		sessionFile: session.getSessionFile(),
		sessionId: session.getSessionId(),
		getContextUsage: () => undefined,
	} as unknown as AgentSession);
}

const temp = mkdtempSync(join(tmpdir(), "vibe-policy-usage-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = temp;

try {
	mkdirSync(join(temp, "extensions"), { recursive: true });
	writeFileSync(join(temp, "extensions", "auto-approve.json"), JSON.stringify({
		defaultMode: "auto",
		evaluator: { memoize: false, reasoningEffort: "low", timeoutMs: 1000 },
	}));
	writeFileSync(join(temp, "extensions", "small-model.json"), JSON.stringify({ provider: "test", model: "small" }));

	const session = SessionManager.create(temp, temp);
	const userId = session.appendMessage({ role: "user", content: "Implement native usage", timestamp: 1 } as UserMessage);
	const mainUsage: Usage = {
		input: 50, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 55,
		cost: { input: 0.05, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.05 },
	};
	const assistantId = session.appendMessage({
		role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "edit", arguments: {} }],
		api: "openai-completions", provider: "main", model: "main-request", responseModel: "main-response",
		usage: mainUsage, stopReason: "toolUse", timestamp: 2,
	} as AssistantMessage);
	const toolUsage: Usage = {
		input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3,
		cost: { input: 0.01, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
	};
	session.appendMessage({
		role: "toolResult", toolCallId: "call-1", toolName: "edit", content: [], isError: false, timestamp: 3, usage: toolUsage,
	} as ToolResultMessage);
	const compactionUsage: Usage = {
		input: 20, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 25,
		cost: { input: 0.02, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02 },
	};
	session.appendCompaction("Earlier work", userId, 100, undefined, false, compactionUsage);
	const baselineStats = sessionStats(session);
	const baselineContext = session.buildSessionContext();
	assert.deepEqual(baselineStats.tokens, { input: 72, output: 11, cacheRead: 0, cacheWrite: 0, total: 83 });
	assert.ok(Math.abs(baselineStats.cost - 0.08) < 1e-9);
	const sessionFile = session.getSessionFile();
	assert.ok(sessionFile, "a user message persists the temporary session file");

	const usage: Usage = {
		input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110,
		cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
	};
	const classifierUsage: Usage = {
		input: 100, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 100,
		cost: { input: 0.01, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01, totalFromProvider: true },
	};
	const model = { provider: "test", id: "small" } as Model<any>;
	const classifier = {
		provider: "test", id: "jev", baseUrl: "https://example.invalid",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	let classifierCalls = 0;
	const records: UsageRecord[] = [];
	let policyText = "";
	const pi = {
		appendUsage(record: UsageRecord) {
			records.push(record);
			session.appendUsage(record.kind, record.provider, record.model, record.usage, record.note);
		},
		events: {
			emit(name: string, request: { respond: (value: Promise<unknown>) => void }) {
				if (name === APPROVAL_GUIDANCE_CHANNEL) request.respond(Promise.resolve({ text: policyText, revision: 0 }));
			},
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd: "/workspace",
		hasUI: false,
		ui: { notify() {} },
		modelRegistry: {
			getAvailable: () => [model],
			hasConfiguredAuth: () => true,
			findOfType: () => classifier,
			getProviderAuthStatus: () => ({ configured: true }),
			classify: async () => {
				classifierCalls++;
					return {
						api: "typesafe-system-one", provider: "test", model: "jev", usage: classifierUsage,
						answers: { verdict: { type: "choice", choice: "review", probabilities: { review: 0.6 }, confidence: 0.1 } },
						stopReason: "stop", timestamp: 1,
					};
			},
			streamSimple: () => ({
				result: async () => ({
					role: "assistant", api: "test", provider: "test", model: "small", responseModel: "physical",
					content: [{ type: "text", text: '{"decision":"allow","reason":"ok"}' }],
					usage, stopReason: "stop", timestamp: 1,
				}),
			}),
		},
	} as unknown as ExtensionContext;
	const gate = new UsageLifecycle();
	gate.startSession();
	const reporter = createBestEffortUsageReporter(pi, ctx, gate);
	const evaluate = (report = reporter) => evaluateVibeCall(pi, ctx, "bash", { command: "unmatched" }, "/workspace", report);

	assert.equal((await evaluate()).decision, "allow");
	assert.equal(records.length, 1);
	assert.equal(records[0]?.kind, "auto-approve");
	assert.equal(records[0]?.provider, "test");
	assert.equal(records[0]?.model, "physical");
	assert.equal(records[0]?.usage.cost.total, 0.03);

	gate.startNavigation("leaf");
	await evaluate();
	assert.equal(records.length, 1, "navigation fences evaluator usage without changing the verdict");
	gate.completeNavigation();
	await evaluate();
	assert.equal(records.length, 1, "completed navigation does not revive the old reporter");
	const currentReporter = createBestEffortUsageReporter(pi, ctx, gate);
	await evaluate(currentReporter);
	assert.equal(records.length, 2, "a current-generation reporter records once");

	writeFileSync(join(temp, "extensions", "auto-approve.json"), JSON.stringify({
		defaultMode: "auto",
		evaluator: {
			backend: "jev", memoize: false, reasoningEffort: "low", timeoutMs: 1000,
			jev: { provider: "test", model: "jev" },
		},
	}));
	const beforeFallback = records.length;
	assert.equal((await evaluate(currentReporter)).decision, "allow");
	assert.equal(classifierCalls, 1);
	assert.equal(records.length, beforeFallback + 2, "classifier and fallback chat are each recorded once");
	assert.deepEqual(records.slice(-2).map((record) => record.model), ["jev", "physical"]);
	assert.deepEqual(records.slice(-2).map((record) => record.usage.cost.total), [0.01, 0.03]);

	const nativeEntries = session.getEntries().filter((entry) => entry.type === "usage" && entry.kind === "auto-approve");
	assert.equal(nativeEntries.length, 4, "the real session file contains each direct and fallback call once");
	const afterStats = sessionStats(session);
	assert.deepEqual(afterStats.tokens, { input: 472, output: 41, cacheRead: 0, cacheWrite: 0, total: 513 });
	assert.ok(Math.abs(afterStats.cost - 0.18) < 1e-9);
	assert.equal(afterStats.assistantMessages, baselineStats.assistantMessages);
	assert.equal(afterStats.toolResults, baselineStats.toolResults);
	const breakdown = getUsageCostBreakdown(session.getEntries());
	assert.deepEqual(breakdown.map(({ key, tokens }) => ({ key, tokens })), [
		{ key: "test/physical", tokens: 330 },
		{ key: "main/main-response", tokens: 55 },
		{ key: "Tools/summaries", tokens: 28 },
		{ key: "test/jev", tokens: 100 },
	]);
	for (const [key, expected] of [["test/physical", 0.09], ["main/main-response", 0.05], ["Tools/summaries", 0.03], ["test/jev", 0.01]] as const) {
		assert.ok(Math.abs((breakdown.find((row) => row.key === key)?.cost ?? 0) - expected) < 1e-9, key);
	}
	assert.deepEqual(session.buildSessionContext(), baselineContext, "native usage does not enter model context");
	const assistantEntry = session.getEntry(assistantId);
	assert.equal(assistantEntry?.type, "message");
	if (assistantEntry?.type === "message" && assistantEntry.message.role === "assistant") {
		assert.deepEqual(assistantEntry.message.usage, mainUsage);
	} else {
		assert.fail("baseline assistant entry moved or changed role");
	}
	const reopened = SessionManager.open(sessionFile, temp);
	assert.deepEqual(sessionStats(reopened), afterStats);
	assert.deepEqual(getUsageCostBreakdown(reopened.getEntries()), breakdown);
	assert.equal(reopened.getEntries().filter((entry) => entry.type === "usage" && entry.kind === "auto-approve").length, 4);

	policyText = "inherited";
	const stale = await evaluateVibeCall(pi, ctx, "bash", { command: "unmatched" }, "/workspace", () => { policyText = ""; });
	assert.equal(stale.decision, "reject", "revocation during evaluation invalidates the verdict");
	console.log("Vibe policy usage attribution, fencing, and real session-file checks passed");
} finally {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(temp, { recursive: true, force: true });
}
