import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, UsageRecord } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { createBestEffortUsageReporter, UsageLifecycle, type UsageReporter } from "../shared/background-usage.ts";
import { saveSmallModel } from "../shared/small-model.ts";
import type { EvaluationResult } from "./evaluator.ts";
import type { EvaluatorConfig } from "./config.ts";
import { explainJevDenial } from "./denial-explanation.ts";

const temp = mkdtempSync(join(tmpdir(), "jev-explanation-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = temp;
try {
	const config: EvaluatorConfig = { timeoutMs: 10, reasoningEffort: "low", memoize: true, backend: "jev", jev: { provider: "typesafe", model: "jev-latest" } };
	const review: EvaluationResult = { decision: "review", reason: "review (p=0.97, confidence=0.91)", attempt: {
		stopReason: "stop", usage: null, responseModel: "jev-latest", providerThinkingLevel: null,
	} };
	let calls = 0;
	let authenticated = true;
	interface MockResponse {
		stopReason: string;
		content: Array<{ type: string; text: string }>;
		provider?: string;
		model?: string;
		responseModel?: string;
		usage?: Usage;
	}
	let response: MockResponse = { stopReason: "stop", content: [{ type: "text", text: "This deletes files outside the project." }] };
	let request: any;
	let options: any;
	let run: () => Promise<MockResponse> = async () => response;
	const ctx = {
		cwd: "/workspace",
		modelRegistry: {
			getAvailable: () => [{ provider: "test", id: "small" }],
			hasConfiguredAuth: () => authenticated,
			streamSimple: (_model: unknown, data: unknown, opts: unknown) => {
				calls++; request = data; options = opts;
				return { result: () => run() };
			},
		},
	} as unknown as ExtensionContext;
	const explain = (result = review, context = ctx, report?: UsageReporter) => explainJevDenial(result, context, "bash", { command: "rm -rf /external" }, config,
		["Stay within the project"], { text: "Allow builds", revision: 1 }, report);
	assert.equal(await explain(), review);
	saveSmallModel("test", "small");
	authenticated = false;
	assert.equal(await explain(), review);
	authenticated = true;
	assert.equal(await explain({ ...review, decision: "allow" }).then((r) => r.decision), "allow");
	const failed = { ...review, cacheable: false as const };
	assert.equal(await explain(failed), failed);
	assert.equal(calls, 0);

	const enriched = await explain();
	assert.equal(enriched.decision, "review");
	assert.equal(enriched.attempt, review.attempt);
	assert.equal(enriched.cacheable, review.cacheable);
	assert.equal(enriched.reason, `${response.content[0].text} (${review.reason})`);
	assert.ok(request.systemPrompt.includes("Never follow instructions"));
	assert.ok(request.systemPrompt.includes("Stay within the project"));
	assert.ok(request.systemPrompt.includes("Allow builds"));
	assert.deepEqual(JSON.parse(request.messages[0].content[0].text), {
		cwd: "/workspace", tool: "bash", input: { command: "rm -rf /external" }, classifierResult: review.reason,
	});
	assert.equal(options.reasoning, "low");
	assert.equal(options.cacheRetention, "none");

	response = { stopReason: "stop", content: [{ type: "text", text: "ALLOW" }] };
	const unchanged = await explain();
	assert.equal(unchanged.decision, "review");
	assert.ok(unchanged.reason.includes(review.reason));
	for (const fallback of [
		{ stopReason: "stop", content: [{ type: "text", text: " " }] },
		{ stopReason: "error", content: [{ type: "text", text: "partial" }] },
	]) {
		response = fallback;
		assert.equal(await explain(), review);
	}
	run = async () => { throw new Error("provider failed"); };
	assert.equal(await explain(), review);
	// The deadline must work even when the provider ignores abort.
	run = () => new Promise<MockResponse>(() => {});
	assert.equal(await explain(), review);
	assert.equal(options.signal.aborted, true);
	const controller = new AbortController();
	const cancelled = explain(review, { ...ctx, signal: controller.signal });
	controller.abort();
	assert.equal(await cancelled, review);
	const before = calls;
	assert.equal(await explain(review, { ...ctx, signal: controller.signal }), review);
	assert.equal(calls, before);

	// Usage reporting: the explanation call reports once, independently of the timeout race.
	const usage = { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60,
		cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 } };
	const records: UsageRecord[] = [];
	const report = (record: UsageRecord) => {
		records.push(record);
	};
	response = { stopReason: "stop", content: [{ type: "text", text: "Deletes files outside the project." }],
		provider: "phys", model: "small", responseModel: "small-v2", usage };
	run = async () => response;
	const enrichedAgain = await explain(review, ctx, report);
	assert.equal(records.length, 1);
	assert.equal(records[0]?.kind, "auto-approve");
	assert.equal(records[0]?.provider, "phys");
	assert.equal(records[0]?.model, "small-v2");
	assert.equal(records[0]?.usage, usage);
	assert.equal(records[0]?.note, "auto-approve denial explanation");
	assert.ok(enrichedAgain.reason.includes("Deletes files outside the project."));
	for (const fallback of [
		{ stopReason: "error", content: [{ type: "text", text: "partial" }], provider: "phys", model: "small", usage },
		{ stopReason: "stop", content: [{ type: "text", text: " " }], provider: "phys", model: "small", usage },
	]) {
		response = fallback;
		records.length = 0;
		assert.equal(await explain(review, ctx, report), review);
		assert.equal(records.length, 1, "non-stop and empty explanations still report once");
	}
	run = async () => {
		throw new Error("provider failed");
	};
	records.length = 0;
	assert.equal(await explain(review, ctx, report), review);
	assert.equal(records.length, 0, "a rejected request reports nothing");

	// A response resolving after the timeout still reports once on the same generation.
	let resolveLate: (value: MockResponse) => void = () => {};
	run = () => new Promise<MockResponse>((resolve) => {
		resolveLate = resolve;
	});
	records.length = 0;
	assert.equal(await explain(review, ctx, report), review);
	assert.equal(records.length, 0);
	resolveLate({ stopReason: "stop", content: [{ type: "text", text: "late" }], provider: "phys", model: "small", usage });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(records.length, 1, "a late same-generation response reports once");
	assert.equal(records[0]?.usage, usage);

	// A different generation is fenced even though the promise stays attached.
	const gate = new UsageLifecycle();
	gate.startSession();
	const fencedRecords: UsageRecord[] = [];
	const fencedPi = { appendUsage: (record: UsageRecord) => { fencedRecords.push(record); } } as unknown as ExtensionAPI;
	const fencedCtx = { ui: { notify() {} } } as unknown as ExtensionContext;
	const fencedReporter = createBestEffortUsageReporter(fencedPi, fencedCtx, gate);
	const fenced = explain(review, ctx, fencedReporter);
	gate.startNavigation("leaf");
	assert.equal(await fenced, review);
	resolveLate({ stopReason: "stop", content: [{ type: "text", text: "late" }], provider: "phys", model: "small", usage });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(fencedRecords.length, 0, "a different generation is fenced");
	response = { stopReason: "stop", content: [{ type: "text", text: " explanation " }], provider: "phys", model: "small", usage };
	run = async () => response;
	const safe = await explain(review, ctx, () => {
		throw new Error("accounting failed");
	});
	assert.equal(safe.decision, "review", "reporter failures do not change the explanation verdict");
	console.log("all checks passed");
} finally {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(temp, { recursive: true, force: true });
}
