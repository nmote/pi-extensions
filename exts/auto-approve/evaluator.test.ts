import type { ExtensionContext, UsageRecord } from "@earendil-works/pi-coding-agent";
import type { Model, Usage } from "@earendil-works/pi-ai";
import type { EvaluatorConfig } from "./config.ts";
import type { UsageReporter } from "../shared/background-usage.ts";
import { evaluateSafety } from "./evaluator.ts";

let failures = 0;
function check(name: string, condition: boolean): void {
	if (condition) {
		console.log(`  ok  ${name}`);
	} else {
		failures++;
		console.error(`FAIL  ${name}`);
	}
}

const model = {} as Model<any>;
const config: EvaluatorConfig = { reasoningEffort: "low", timeoutMs: 1000, memoize: true, backend: "chat", jev: { provider: "typesafe", model: "jev-latest" } };

function context(
	stopReason: string,
	decision: "allow" | "review" = "allow",
	onSystemPrompt?: (prompt: string) => void,
	onOptions?: (options: { reasoning?: string }) => void,
): ExtensionContext {
	const verdict = JSON.stringify({ decision, reason: decision === "allow" ? "safe" : "needs confirmation" });
	return {
		cwd: "/workspace",
		modelRegistry: {
			streamSimple: (_model: unknown, request: { systemPrompt: string }, options: { reasoning?: string }) => {
				onSystemPrompt?.(request.systemPrompt);
				onOptions?.(options);
				return { result: async () => ({ stopReason, content: [{ type: "text", text: verdict }] }) };
			},
		},
	} as unknown as ExtensionContext;
}

function usageContext(response: Record<string, unknown>, records: UsageRecord[], reporter?: UsageReporter): ExtensionContext {
	return {
		cwd: "/workspace",
		modelRegistry: {
			streamSimple: () => ({ result: async () => response }),
		},
		reportUsage: reporter ?? ((record: UsageRecord) => {
			records.push(record);
		}),
	} as unknown as ExtensionContext;
}

async function main(): Promise<void> {
	let reasoning: string | undefined;
	const completed = await evaluateSafety(
		model,
		context("stop", "allow", undefined, (options) => {
			reasoning = options.reasoning;
		}),
		"bash",
		{ command: "git status" },
		config,
	);
	check("accepts an allow verdict", completed.decision === "allow" && completed.cacheable !== false);
	check("requests the configured reasoning effort", reasoning === "low");

	const review = await evaluateSafety(model, context("stop", "review"), "bash", { command: "git status" }, config);
	check("accepts a review verdict", review.decision === "review" && review.reason === "needs confirmation");

	let systemPrompt = "";
	await evaluateSafety(
		model,
		context("stop", "allow", (prompt) => {
			systemPrompt = prompt;
		}),
		"pup_run",
		{ args: ["monitors", "list"] },
		config,
		["Approve only read-only pup commands"],
	);
	check(
		"adds matching context to the evaluator system prompt",
		systemPrompt.includes('"Approve only read-only pup commands"') &&
			systemPrompt.includes("trusted, user-configured") &&
			systemPrompt.includes("judge the entire tool call"),
	);

	const failed = await evaluateSafety(model, context("error"), "bash", { command: "git status" }, config);
	check("rejects partial output from failed evaluations", failed.decision === "review" && failed.cacheable === false);

	const aborted = await evaluateSafety(model, context("aborted"), "bash", { command: "git status" }, config);
	check("rejects partial output from aborted evaluations", aborted.decision === "review" && aborted.cacheable === false);

	const usage: Usage = {
		input: 120, output: 30, cacheRead: 5, cacheWrite: 7, totalTokens: 162,
		cost: { input: 0.004, output: 0.006, cacheRead: 0.001, cacheWrite: 0.002, total: 0.013, totalFromProvider: true },
	};
	const allowText = [{ type: "text", text: '{"decision":"allow","reason":"ok"}' }];
	{
		const records: UsageRecord[] = [];
		const response = { stopReason: "stop", content: allowText, provider: "physical-provider", model: "requested-model", responseModel: "physical-model", usage };
		const result = await evaluateSafety(model, usageContext(response, records), "bash", { command: "git status" }, config);
		check("reports a direct chat call once with physical response attribution",
			result.decision === "allow" && records.length === 1 && records[0]?.kind === "auto-approve" &&
				records[0].provider === "physical-provider" && records[0].model === "physical-model" &&
				records[0].usage === usage && records[0].note === "auto-approve chat evaluator");
	}
	{
		const records: UsageRecord[] = [];
		const response = { stopReason: "stop", content: allowText, provider: "p", model: "requested-model", usage };
		await evaluateSafety(model, usageContext(response, records), "bash", { command: "git status" }, config);
		check("falls back to the requested model when no response model is exposed",
			records.length === 1 && records[0]?.model === "requested-model");
	}
	{
		const records: UsageRecord[] = [];
		const response = { stopReason: "length", content: [], provider: "p", model: "m", usage };
		const result = await evaluateSafety(model, usageContext(response, records), "bash", { command: "git status" }, config);
		check("reports usage for non-stop responses before verdict handling",
			result.decision === "review" && result.cacheable === false && result.attempt?.failure === "non-stop" && records.length === 1);
	}
	{
		const records: UsageRecord[] = [];
		const response = { stopReason: "stop", content: [{ type: "text", text: "not json" }], provider: "p", model: "m", usage };
		const result = await evaluateSafety(model, usageContext(response, records), "bash", { command: "git status" }, config);
		check("reports usage for unparseable responses",
			result.cacheable === false && result.attempt?.failure === "parse" && records.length === 1);
	}
	{
		const records: UsageRecord[] = [];
		const response = { stopReason: "stop", content: allowText, provider: "p", model: "m" };
		await evaluateSafety(model, usageContext(response, records), "bash", { command: "git status" }, config);
		check("reports nothing when the response carries no usage", records.length === 0);
	}
	{
		const records: UsageRecord[] = [];
		const zero: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
		const response = { stopReason: "stop", content: allowText, provider: "p", model: "m", usage: zero };
		await evaluateSafety(model, usageContext(response, records), "bash", { command: "git status" }, config);
		check("reports a reported zero usage once", records.length === 1 && records[0]?.usage === zero);
	}
	{
		const response = { stopReason: "stop", content: allowText, provider: "p", model: "m", usage };
		const result = await evaluateSafety(model, usageContext(response, [], () => {
			throw new Error("accounting failed");
		}), "bash", { command: "git status" }, config);
		check("reporter failures do not change the verdict", result.decision === "allow" && result.cacheable !== false);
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
