import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import type { AssistantMessage, Model, ToolResultMessage, Usage, UserMessage } from "@earendil-works/pi-ai";
import {
	AgentSession,
	SessionManager,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionStats,
} from "@earendil-works/pi-coding-agent";
import { getUsageCostBreakdown } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/usage-totals.js";
import { registerSessionTopic, type SessionTopicDependencies } from "./index.ts";
import type { PromptSummaryResult } from "./topic.ts";
import {
	SESSION_TOPIC_USAGE_ENTRY,
	SESSION_TOPIC_USAGE_KIND,
	pendingSessionTopicUsage,
	restoreSessionTopicUsage,
	sessionTopicUsageNote,
} from "./usage.ts";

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

const schemaRecord = {
	id: "123e4567-e89a-42d3-a456-426614174000",
	provider: "background-provider",
	model: "background-response",
	usage: backgroundUsage,
};
const journal = pendingSessionTopicUsage(schemaRecord);
assert.equal(journal.version, 1);
const restored = restoreSessionTopicUsage(journal);
assert.deepEqual(restored, schemaRecord);
assert.notEqual(restored.usage, schemaRecord.usage);
assert.notEqual(restored.usage.cost, schemaRecord.usage.cost);

const zeroUsage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: true },
};
assert.deepEqual(
	restoreSessionTopicUsage(pendingSessionTopicUsage({ ...schemaRecord, usage: zeroUsage })).usage,
	zeroUsage,
	"reported zero survives journal validation",
);

const numericPaths = [
	"input",
	"output",
	"cacheRead",
	"cacheWrite",
	"cacheWrite1h",
	"reasoning",
	"imageOutput",
	"totalTokens",
	"cost.input",
	"cost.output",
	"cost.cacheRead",
	"cost.cacheWrite",
	"cost.total",
];
for (const path of numericPaths) {
	for (const value of [-1, Number.POSITIVE_INFINITY, Number.NaN]) {
		const invalid = structuredClone(journal) as any;
		const parts = path.split(".");
		const key = parts.pop()!;
		const parent = parts.reduce((object, part) => object[part], invalid.usage);
		parent[key] = value;
		assert.throws(() => restoreSessionTopicUsage(invalid), /Invalid or unsupported/, `${path}=${value}`);
	}
}
for (const invalid of [
	{ ...journal, version: 2 },
	{ ...journal, id: "" },
	{ ...journal, provider: "" },
	{ ...journal, model: "" },
	{ ...journal, usage: { ...journal.usage, cost: { ...journal.usage.cost, totalFromProvider: "yes" } } },
	{ ...journal, usage: { ...journal.usage, imageOutput: "2" } },
]) {
	assert.throws(() => restoreSessionTopicUsage(invalid), /Invalid or unsupported/);
}
console.log("  ok  session-topic journal validation preserves complete usage and rejects invalid records");

function sessionStats(session: SessionManager): SessionStats {
	return AgentSession.prototype.getSessionStats.call({
		sessionManager: session,
		sessionFile: session.getSessionFile(),
		sessionId: session.getSessionId(),
		getContextUsage: () => undefined,
	} as unknown as AgentSession);
}

function bindRuntime(
	session: SessionManager,
	generatePromptSummary: SessionTopicDependencies["generatePromptSummary"],
): (event: string, value: any) => Promise<void> {
	type Handler = (event: any, ctx: ExtensionContext) => any;
	const handlers = new Map<string, Handler[]>();
	const model = { provider: "test", id: "tiny" } as Model<any>;
	const pi = {
		on(event: string, handler: Handler) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerCommand() {},
		appendEntry(customType: string, data: unknown) {
			session.appendCustomEntry(customType, data);
		},
		appendUsage(record: { kind: string; provider: string; model: string; usage: Usage; note?: string }) {
			session.appendUsage(record.kind, record.provider, record.model, record.usage, record.note);
		},
		getSessionName: () => session.getSessionName(),
		setSessionName(name: string) {
			session.appendSessionInfo(name);
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		mode: "tui",
		hasUI: true,
		signal: new AbortController().signal,
		sessionManager: session,
		modelRegistry: {
			getAvailable: () => [model],
			hasConfiguredAuth: () => true,
		},
		ui: {
			notify() {},
			setStatus() {},
			setWidget() {},
			theme: { fg: (_color: string, text: string) => text },
		},
	} as unknown as ExtensionContext;
	const dependencies: SessionTopicDependencies = {
		loadConfig: () => ({ provider: "test", model: "tiny" }),
		saveModel() {},
		generatePromptSummary,
		generateTopic: async () => {
			throw new Error("unexpected topic generation");
		},
		backlogReferences: async () => [],
	};
	registerSessionTopic(pi, dependencies);
	return async (event, value) => {
		for (const handler of handlers.get(event) ?? []) await handler(value, ctx);
	};
}

const tempDir = mkdtempSync(join(tmpdir(), "session-topic-usage-"));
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
	session.appendSessionInfo("Existing topic");
	const sessionFile = session.getSessionFile();
	assert.ok(sessionFile, "a user message persists the temporary session file");

	let markStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	let release!: (result: PromptSummaryResult) => void;
	const emit = bindRuntime(session, () => {
		markStarted();
		return new Promise((resolve) => {
			release = resolve;
		});
	});
	await emit("session_start", { type: "session_start", reason: "startup" });
	const baselineStats = sessionStats(session);
	const baselineBreakdown = getUsageCostBreakdown(session.getEntries());
	const baselineContext = session.buildSessionContext();
	assert.deepEqual(baselineStats.tokens, { input: 152, output: 31, cacheRead: 15, cacheWrite: 1, total: 199 });
	assert.equal(baselineStats.cost, 0.65625);
	assert.deepEqual(baselineBreakdown, [
		{ key: "main-provider/main-response", cost: 0.4375, tokens: 130 },
		{ key: "Tools/summaries", cost: 0.21875, tokens: 69 },
	]);

	await emit("message_end", { type: "message_end", message: userMessage });
	await started;
	release({
		promptSummary: "Implement native usage accounting",
		usage: backgroundUsage,
		usageReported: true,
		provider: "background-provider",
		model: "background-response",
	});
	for (let index = 0; index < 50; index++) {
		if (session.getEntries().some((entry) => entry.type === "usage" && entry.kind === SESSION_TOPIC_USAGE_KIND)) break;
		await tick();
	}
	for (let index = 0; index < 5; index++) await tick();

	const nativeEntries = session.getEntries().filter(
		(entry) => entry.type === "usage" && entry.kind === SESSION_TOPIC_USAGE_KIND,
	);
	assert.equal(nativeEntries.length, 1, "the real session file contains one native background entry");
	const native = nativeEntries[0]!;
	assert.equal(native.type, "usage");
	if (native.type !== "usage") throw new Error("unreachable");
	assert.equal(native.provider, "background-provider");
	assert.equal(native.model, "background-response");
	assert.deepEqual(native.usage, backgroundUsage);
	const journals = session.getEntries().filter(
		(entry) => entry.type === "custom" && entry.customType === SESSION_TOPIC_USAGE_ENTRY,
	);
	assert.equal(journals.length, 1);
	const journalEntry = journals[0]!;
	assert.equal(journalEntry.type, "custom");
	if (journalEntry.type !== "custom") throw new Error("unreachable");
	const restoredRecord = restoreSessionTopicUsage(journalEntry.data);
	assert.equal(native.note, sessionTopicUsageNote(restoredRecord.id));

	const afterStats = sessionStats(session);
	assert.deepEqual(afterStats.tokens, { input: 159, output: 36, cacheRead: 18, cacheWrite: 3, total: 216 });
	assert.equal(afterStats.cost, 0.78125);
	assert.equal(afterStats.assistantMessages, baselineStats.assistantMessages);
	assert.equal(afterStats.toolResults, baselineStats.toolResults);
	assert.deepEqual(getUsageCostBreakdown(session.getEntries()), [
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
	assert.deepEqual(session.buildSessionContext(), baselineContext, "native and journal entries do not enter model context");

	const reopened = SessionManager.open(sessionFile, tempDir);
	assert.deepEqual(sessionStats(reopened), afterStats);
	assert.deepEqual(getUsageCostBreakdown(reopened.getEntries()), getUsageCostBreakdown(session.getEntries()));
	assert.deepEqual(reopened.buildSessionContext(), baselineContext);
	const emitReopened = bindRuntime(reopened, async () => {
		throw new Error("restore must not generate metadata");
	});
	await emitReopened("session_start", { type: "session_start", reason: "resume" });
	assert.equal(
		reopened.getEntries().filter((entry) => entry.type === "usage" && entry.kind === SESSION_TOPIC_USAGE_KIND).length,
		1,
		"reopen and restore do not duplicate native usage",
	);
	assert.deepEqual(sessionStats(reopened), afterStats);
	console.log("  ok  real session-file totals, model rows, assistant usage, context, and reopen dedupe match exactly");
} finally {
	rmSync(tempDir, { recursive: true, force: true });
}
