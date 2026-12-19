import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
import { getUsageCostBreakdown } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/usage-totals.js";
import { createBestEffortUsageReporter, UsageLifecycle } from "../shared/background-usage.ts";
import type { EvaluatorConfig } from "./config.ts";
import { evaluateSafety } from "./evaluator.ts";

function sessionStats(session: SessionManager): SessionStats {
	return AgentSession.prototype.getSessionStats.call({
		sessionManager: session,
		sessionFile: session.getSessionFile(),
		sessionId: session.getSessionId(),
		getContextUsage: () => undefined,
	} as unknown as AgentSession);
}

const backgroundUsage: Usage = {
	input: 7,
	output: 5,
	cacheRead: 3,
	cacheWrite: 2,
	cacheWrite1h: 1,
	reasoning: 4,
	imageOutput: 2,
	totalTokens: 17,
	cost: {
		input: 0.03125,
		output: 0.0625,
		cacheRead: 0.015625,
		cacheWrite: 0.015625,
		total: 0.125,
		totalFromProvider: true,
	},
};

const config: EvaluatorConfig = {
	reasoningEffort: "low", timeoutMs: 1000, memoize: true, backend: "chat",
	jev: { provider: "typesafe", model: "jev-latest" },
};
const model = {} as Model<any>;
const response = {
	stopReason: "stop",
	content: [{ type: "text", text: '{"decision":"allow","reason":"ok"}' }],
	provider: "background-provider",
	model: "background-request",
	responseModel: "background-response",
	usage: backgroundUsage,
};

function bindRuntime(session: SessionManager) {
	const records: UsageRecord[] = [];
	const warnings: string[] = [];
	const pi = {
		appendUsage(record: UsageRecord) {
			records.push(record);
			session.appendUsage(record.kind, record.provider, record.model, record.usage, record.note);
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd: session.getCwd(),
		ui: { notify: (message: string) => { warnings.push(message); } },
		modelRegistry: {
			streamSimple: () => ({ result: async () => response }),
		},
	} as unknown as ExtensionContext;
	const evaluate = (lifecycle: UsageLifecycle) => evaluateSafety(model, {
		cwd: session.getCwd(),
		modelRegistry: ctx.modelRegistry,
		reportUsage: createBestEffortUsageReporter(pi, ctx, lifecycle),
	}, "bash", { command: "git status" }, config);
	return { records, warnings, evaluate };
}

function autoApproveEntries(session: SessionManager) {
	return session.getEntries().filter((entry) => entry.type === "usage" && entry.kind === "auto-approve");
}

const tempDir = mkdtempSync(join(tmpdir(), "auto-approve-usage-"));
try {
	const session = SessionManager.create(tempDir, tempDir);
	const userMessage: UserMessage = { role: "user", content: "Implement native usage", timestamp: 1 };
	const userId = session.appendMessage(userMessage);
	const assistantUsage: Usage = {
		input: 100,
		output: 20,
		cacheRead: 10,
		cacheWrite: 0,
		totalTokens: 130,
		cost: { input: 0.25, output: 0.125, cacheRead: 0.0625, cacheWrite: 0, total: 0.4375 },
	};
	const assistantMessage = {
		role: "assistant",
		content: [{ type: "toolCall", id: "call-1", name: "edit", arguments: {} }],
		api: "openai-completions",
		provider: "main-provider",
		model: "main-request",
		responseModel: "main-response",
		usage: assistantUsage,
		stopReason: "toolUse",
		timestamp: 2,
	} as AssistantMessage;
	const assistantId = session.appendMessage(assistantMessage);
	const toolUsage: Usage = {
		input: 2,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 3,
		cost: { input: 0.03125, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.03125 },
	};
	const toolMessage: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "edit",
		content: [],
		isError: false,
		timestamp: 3,
		usage: toolUsage,
	};
	session.appendMessage(toolMessage);
	const compactionUsage: Usage = {
		input: 50,
		output: 10,
		cacheRead: 5,
		cacheWrite: 1,
		totalTokens: 66,
		cost: { input: 0.125, output: 0.0625, cacheRead: 0, cacheWrite: 0, total: 0.1875 },
	};
	session.appendCompaction("Earlier work", userId, 100, undefined, false, compactionUsage);
	const sessionFile = session.getSessionFile();
	assert.ok(sessionFile, "a user message persists the temporary session file");

	const runtime = bindRuntime(session);
	const lifecycle = new UsageLifecycle();
	lifecycle.startSession();
	const baselineStats = sessionStats(session);
	const baselineBreakdown = getUsageCostBreakdown(session.getEntries());
	const baselineContext = session.buildSessionContext();
	assert.deepEqual(baselineStats.tokens, { input: 152, output: 31, cacheRead: 15, cacheWrite: 1, total: 199 });
	assert.equal(baselineStats.cost, 0.65625);
	assert.deepEqual(baselineBreakdown, [
		{ key: "main-provider/main-response", cost: 0.4375, tokens: 130 },
		{ key: "Tools/summaries", cost: 0.21875, tokens: 69 },
	]);

	const result = await runtime.evaluate(lifecycle);
	assert.equal(result.decision, "allow");
	assert.equal(runtime.records.length, 1);
	assert.equal(runtime.warnings.length, 0);
	assert.equal(runtime.records[0]?.kind, "auto-approve");
	assert.equal(runtime.records[0]?.provider, "background-provider");
	assert.equal(runtime.records[0]?.model, "background-response");
	assert.equal(runtime.records[0]?.usage, backgroundUsage);
	assert.equal(runtime.records[0]?.note, "auto-approve chat evaluator");

	const nativeEntries = autoApproveEntries(session);
	assert.equal(nativeEntries.length, 1, "the real session file contains one native auto-approve entry");
	const native = nativeEntries[0]!;
	assert.equal(native.type, "usage");
	if (native.type !== "usage") throw new Error("unreachable");
	assert.equal(native.provider, "background-provider");
	assert.equal(native.model, "background-response");
	assert.deepEqual(native.usage, backgroundUsage);
	assert.equal(native.note, "auto-approve chat evaluator");

	const afterStats = sessionStats(session);
	assert.deepEqual(afterStats.tokens, { input: 159, output: 36, cacheRead: 18, cacheWrite: 3, total: 216 });
	assert.equal(afterStats.cost, 0.78125);
	assert.equal(afterStats.assistantMessages, baselineStats.assistantMessages);
	assert.equal(afterStats.toolResults, baselineStats.toolResults);
	const afterBreakdown = getUsageCostBreakdown(session.getEntries());
	assert.deepEqual(afterBreakdown, [
		{ key: "main-provider/main-response", cost: 0.4375, tokens: 130 },
		{ key: "Tools/summaries", cost: 0.21875, tokens: 69 },
		{ key: "background-provider/background-response", cost: 0.125, tokens: 17 },
	]);
	const assistantEntry = session.getEntry(assistantId);
	assert.equal(assistantEntry?.type, "message");
	if (assistantEntry?.type === "message" && assistantEntry.message.role === "assistant") {
		assert.deepEqual(assistantEntry.message.usage, assistantUsage);
	} else {
		assert.fail("baseline assistant entry moved or changed role");
	}
	assert.deepEqual(session.buildSessionContext(), baselineContext, "native usage entries do not enter model context");

	const reopened = SessionManager.open(sessionFile, tempDir);
	assert.deepEqual(sessionStats(reopened), afterStats);
	assert.deepEqual(getUsageCostBreakdown(reopened.getEntries()), afterBreakdown);
	assert.deepEqual(reopened.buildSessionContext(), baselineContext);

	// A reloaded runtime starts closed: evaluations still succeed but write nothing
	// until session start opens a new generation.
	const reloaded = bindRuntime(reopened);
	const staleLifecycle = new UsageLifecycle();
	assert.equal((await reloaded.evaluate(staleLifecycle)).decision, "allow");
	assert.equal(autoApproveEntries(reopened).length, 1, "a closed lifecycle writes nothing to the reopened file");
	staleLifecycle.startSession();
	assert.equal((await reloaded.evaluate(staleLifecycle)).decision, "allow");
	assert.equal(autoApproveEntries(reopened).length, 2, "a fresh generation appends exactly one entry");
	const finalStats = sessionStats(reopened);
	assert.deepEqual(finalStats.tokens, { input: 166, output: 41, cacheRead: 21, cacheWrite: 5, total: 233 });
	assert.equal(finalStats.cost, 0.90625);
	assert.deepEqual(reopened.buildSessionContext(), baselineContext);
	console.log("  ok  real session-file totals, model rows, assistant usage, context, and reload fencing match exactly");
} finally {
	rmSync(tempDir, { recursive: true, force: true });
}
