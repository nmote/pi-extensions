import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager, type ExtensionAPI, type ExtensionContext, type ModelRegistry, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { VIBE_MODELS_CHANNEL } from "../../shared/vibe-models.ts";
import { AcpClient } from "./acp.ts";
import { resolveSubagentTask, VIBE_APPROVAL_SENTENCE, type SubagentTaskInput } from "./agents.ts";
import { registerSubagents } from "../index.ts";
import { SubagentManager, type SubagentManagerOptions, type SubagentSnapshot, type UsageTotals } from "./manager.ts";
import type { SubagentModelsConfig } from "./model-config.ts";
import { SUBAGENT_STATE_ENTRY, restoreSubagents, subagentState } from "./state.ts";
import { SupervisorMcpHost } from "./supervisor-mcp.ts";
import { normalizeVibeCall, notionalCost, resolveVibeModelPrices, supervisorToolPermissionEnv, VIBE_TO_PI_MODEL, type VibeInvocation } from "./vibe.ts";

let failures = 0;
function check(name: string, condition: boolean): void {
	if (condition) console.log(`  ok  ${name}`);
	else { failures++; console.error(`FAIL  ${name}`); }
}

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-vibe-test-")));
const scenarioPath = join(cwd, "scenario.json");
const logPath = join(cwd, "log.jsonl");
const invocation = { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url))] };
const alias = "mistral-large-4-0";
const otherAlias = "mistral-medium-latest";
const flashAlias = "mistral-5-0-flash";
const model = `vibe/${alias}`;
const execution = { provider: "vibe", model: alias, thinkingLevel: "minimal" } as const;
let preferences: SubagentModelsConfig = { execution };
const env = {
	FAKE_ACP_SCENARIO: scenarioPath, FAKE_ACP_LOG: logPath, PI_CODING_AGENT_DIR: cwd,
	VIBE_ACP_LOGGING_ENABLED: "1", PI_SESSION_CUSTOM: "parent-only",
};
const originalEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
Object.assign(process.env, env);
const inheritedSkills = process.env.VIBE_SKILL_PATHS;
delete process.env.VIBE_SKILL_PATHS;
writeFileSync(join(cwd, "settings.json"), JSON.stringify({ skills: ["shared", "filtered", "standalone.md"] }));
for (const root of ["shared", "filtered"]) {
	mkdirSync(join(cwd, root, "review"), { recursive: true });
	writeFileSync(join(cwd, root, "review/SKILL.md"), "---\nname: review\ndescription: Review changes\n---\nReview\n");
}
writeFileSync(join(cwd, "filtered/.ignore"), "review/\n");
const managers: SubagentManager[] = [];
const ctx = { hasUI: false } as ExtensionContext;
function manager(onApprovalRequest?: SubagentManagerOptions["onApprovalRequest"], onEvaluateCall?: SubagentManagerOptions["onEvaluateCall"], onStat?: SubagentManagerOptions["onStat"]): SubagentManager {
	const result = new SubagentManager({ resolveVibeCommand: () => invocation, loadVibePreferences: () => preferences, onApprovalRequest, onEvaluateCall, onStat });
	managers.push(result);
	return result;
}
const task = (input?: Partial<SubagentTaskInput>, mode = "manual") => resolveSubagentTask({
	task: "/literal task", slot: input?.model === undefined ? "execution" : undefined, ...input,
}, { cwd, autoApproveMode: mode }, preferences);
const opts = [
	{ optionId: "allow_once", name: "Allow once", kind: "allow_once" },
	{ optionId: "allow_always", name: "Allow session", kind: "allow_always" },
	{ optionId: "reject_once", name: "Deny", kind: "reject_once" },
];
const call = (id: string, command: string, options = opts) => [
	{ update: { sessionUpdate: "tool_call", toolCallId: id, _meta: { tool_name: "bash" }, title: "Run command", rawInput: { command } } },
	{ permission: { toolCallId: id, options } },
];
const done = [
	{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } },
	{ update: { sessionUpdate: "usage_update", used: 20, size: 100, _meta: { promptTokens: 10, completionTokens: 2, totalTokens: 12 } } },
	{ update: { sessionUpdate: "usage_update", used: 20, size: 100, _meta: { promptTokens: 10, completionTokens: 2, totalTokens: 12 } } },
	{ stopReason: "end_turn" },
];
function scenario(script: unknown[], options: {
	configOptions?: unknown[]; loadError?: string; loadPermission?: boolean; protocolVersion?: number; ignoreConfigId?: string; modelThinking?: Record<string, string>;
	aliases?: string[]; cancelUsage?: Record<string, unknown>; termUsage?: Record<string, unknown>;
} = {}) {
	writeFileSync(scenarioPath, JSON.stringify({ script, ...options }));
	writeFileSync(logPath, "");
}
const rows = () => readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const outcomes = () => rows().flatMap((row) => row.outcome ? [row.outcome.optionId ?? row.outcome.outcome] : []);

// Observe connection parameters in memory while exercising the real ACP process and MCP host.
const hostConfigEnv = SupervisorMcpHost.prototype.mcpServerConfigEnv;
let control: { path: string; token: string } | undefined;
SupervisorMcpHost.prototype.mcpServerConfigEnv = function(path, token) {
	control = { path, token };
	return hostConfigEnv.call(this, path, token);
};
const originalLoad = AcpClient.prototype.loadSession;
const loaded: string[] = [];
AcpClient.prototype.loadSession = function(params) {
	loaded.push(params.sessionId);
	return originalLoad.call(this, params);
};
const originalPrompt = AcpClient.prototype.prompt;
const prompts: string[] = [];
let afterPrompt: (() => Promise<void>) | undefined;
AcpClient.prototype.prompt = async function(id, content) {
	prompts.push(content);
	const hook = afterPrompt;
	afterPrompt = undefined;
	const result = await originalPrompt.call(this, id, content);
	await hook?.();
	return result;
};
async function mcp(name: string, args: Record<string, unknown>): Promise<string> {
	if (!control) throw new Error("Supervisor endpoint was not registered");
	const { path, token } = control;
	const socket = createConnection(path);
	try {
		await once(socket, "connect");
		socket.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { token, name, arguments: args } }) + "\n");
		let body = "";
		for await (const data of socket) body += String(data);
		const response = JSON.parse(body);
		if (response.error) throw new Error(response.error.message);
		return response.result?.content?.[0]?.text ?? "";
	} finally { socket.destroy(); }
}

const timeout = setTimeout(() => {
	console.error("Vibe integration test timed out");
	process.exit(1);
}, 20_000);
try {
	const direct = resolveSubagentTask({ task: "test", model }, { cwd });
	check("an explicit Vibe model needs no saved configuration",
		direct.backend === "vibe" && direct.model === model && direct.vibeModel === alias);
	const slotted = task();
	check("a Vibe slot supplies the backend, alias and effort",
		slotted.backend === "vibe" && slotted.model === model && slotted.vibeModel === alias && slotted.thinkingLevel === "minimal");
	const original = { file_path: "private.txt" };
	const normalized = normalizeVibeCall("file_system.read_file", original);
	check("Vibe normalization maps file tools, preserves path precedence and leaves wire arguments intact", normalized.tool === "read"
		&& normalized.input.path === "private.txt" && !("path" in original)
		&& normalizeVibeCall("write_file", { file_path: "ignored", path: "explicit" }).input.path === "explicit"
		&& normalizeVibeCall("write_file", {}).tool === "write" && normalizeVibeCall("file_system.glob", {}).tool === "find"
		&& normalizeVibeCall("bash", {}).tool === "bash");
	const pinned = supervisorToolPermissionEnv();
	check("only the review tool is pinned to always via the VIBE_TOOLS__ env config layer",
		Object.keys(pinned).length === 1 && pinned["VIBE_TOOLS__PI-SUPERVISOR_REQUEST_HUMAN_REVIEW__PERMISSION"] === "always");
	const fakeRegistry = {
		getModelsOfType: () => [
			{ id: "mistral-large-4", provider: "mistral", cost: { input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0 } },
			{ id: "mistral-5-flash", provider: "mistral", cost: { input: 0.21, output: 0.6, cacheRead: 0.025, cacheWrite: 0 } },
			{ id: "mistral-large-44", provider: "mistral", cost: { input: 9, output: 9, cacheRead: 9, cacheWrite: 0 } },
			{ id: "mistral-medium-latest", provider: "mistral", cost: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 } },
			{ id: "other-large-4", provider: "openai", cost: { input: 5, output: 5, cacheRead: 5, cacheWrite: 0 } },
		],
	} as unknown as ModelRegistry;
	check("vibe model prices resolve only through the hardcoded alias map",
		resolveVibeModelPrices("mistral-large-4-0", fakeRegistry)?.input === 0.7
		&& resolveVibeModelPrices(flashAlias, fakeRegistry)?.input === 0.21
		&& resolveVibeModelPrices("mistral-medium-latest", fakeRegistry)?.input === 1.5
		&& resolveVibeModelPrices("mistral-large-4", fakeRegistry) === undefined
		&& resolveVibeModelPrices("mistral-large-44", fakeRegistry) === undefined
		&& resolveVibeModelPrices("mistral-large-4-0-x", fakeRegistry) === undefined
		&& resolveVibeModelPrices("other-large-4-x", fakeRegistry) === undefined
		&& resolveVibeModelPrices("nope", fakeRegistry) === undefined
		&& resolveVibeModelPrices("mistral-large-4-0", undefined) === undefined);
	check("the alias map covers every alias the fake agent advertises",
		["mistral-large-4-0", "mistral-medium-latest"].every((advertised) => VIBE_TO_PI_MODEL.has(advertised)));
	check("notional cost charges cached prompt tokens only at the cached rate",
		Math.abs(notionalCost("mistral-large-4-0", fakeRegistry, 3_000_000, 500_000, 2_000_000) - 1.89) < 1e-9
		&& notionalCost("nope", fakeRegistry, 1_000_000, 0, 0) === 0);
	writeFileSync(join(cwd, "AGENT_CONFIG.md"), "Shared global test instructions.\n");
	scenario([...done]);
	const [withConfig] = await manager().start([task({ thinkingLevel: "high" })], cwd, ctx);
	check("Vibe applies explicit high effort with the thought_level category",
		rows().some((row) => row.configId === "thinking" && row.value === "high"));
	const promptText = rows().map((row) => row.promptText ?? "").join("\n");
	check("vibe subagent prompt includes the global agent config block", withConfig?.status === "idle"
		&& promptText.includes("<global_user_instructions>") && promptText.includes("Shared global test instructions."));
	const pi = resolveSubagentTask({ task: "test", slot: "judgment" }, { cwd }, { judgment: { provider: "test", model: "pi", thinkingLevel: "high" } });
	check("Pi may select a saved Pi slot", pi.model === "test/pi" && pi.thinkingLevel === "high");

	const select = (id: string, category: string, values: string[]) => ({ id, category, type: "select", currentValue: values[0],
		options: values.map((value) => ({ name: value, value })) });
	scenario([...call("c1", "printf test"), ...done], { configOptions: [
		select("approval", "mode", ["ask", "smart-approve"]),
		select("alias", "model", ["mistral-medium-latest", alias]),
		select("thinking", "thinking", ["medium", "low", "high"]),
	], modelThinking: { [alias]: "high" } });
	let directDialogs = 0, allowEvaluations = 0;
	const approve = manager(async (_ctx, title) => {
		directDialogs++;
		return title.includes("printf test") ? "Allow once" : undefined;
	}, async (requestCtx, tool, input) => {
		allowEvaluations++;
		return { decision: requestCtx.cwd === cwd && tool === "bash" && input.command === "printf test" ? "allow" : "reject", reason: "test verdict" };
	});
	const [first] = await approve.start([task()], cwd, ctx);
	await assert.rejects(approve.steer(first.id, "clarify"), /Vibe messaging is unsupported.*subagent_continue/);
	check("Vibe uses the selected model and effort, asks for approval, and returns output", first?.status === "idle" && first.output === "done"
		&& outcomes().join() === "allow_once" && rows().some((row) => row.configId === "alias" && row.value === alias)
		&& rows().some((row) => row.configId === "thinking" && row.value === "low") && first.model === `vibe/${alias}`);
	check("the first prompt has a task prefix and supervisor instructions", prompts[0]?.startsWith("Task: /literal task") === true
		&& prompts[0].includes("You are a subagent supervised by a parent coding agent"));
	check("usage updates are cumulative", first.totalUsage.totalTokens === 12 && first.contextUsage?.percent === 20
		&& approve.consumeUsage([first.id]).totalTokens === 12 && approve.consumeUsage([first.id]).totalTokens === 0);

	const childEnv = rows().find((row) => row.env)?.env;
	check("Vibe receives only global directories without ignored skills",
		childEnv?.VIBE_SKILL_PATHS === JSON.stringify([join(cwd, "shared")]));
	check("managed Vibe disables wire logging and strips PI_SESSION_*", childEnv?.VIBE_ACP_LOGGING_ENABLED === "0" && childEnv?.PI_SESSION_CUSTOM === null);
	preferences = { execution: { ...execution, model: otherAlias, thinkingLevel: "medium" } };
	const second = await approve.continue(first.id, "follow up", () => "auto", ctx);
	check("live continue keeps the session and model but rereads slot effort", second.status === "idle" && second.taskNumber === 2
		&& second.usage.totalTokens === 0 && prompts.at(-1) === "Task: follow up" && !loaded.length
		&& rows().filter((row) => row.configId === "approval").map((row) => row.value).join() === "ask,ask"
		&& rows().filter((row) => row.configId === "alias").map((row) => row.value).join() === alias
		&& rows().filter((row) => row.configId === "thinking").map((row) => row.value).join() === "low,medium"
		&& second.model === model);
	check("auto uses the parent evaluator and allows without a human dialog", allowEvaluations === 1 && directDialogs === 1
		&& outcomes().join() === "allow_once,allow_once");
	preferences = { execution: { provider: "vibe", model: otherAlias } };
	await approve.continue(first.id, "without slot effort", () => "auto", ctx);
	check("clearing slot effort restores the live model's default", rows().filter((row) => row.configId === "thinking")
		.map((row) => row.value).join() === "low,medium,high");
	const legacy = subagentState(approve.persistedState());
	Object.assign(legacy.runs[0].task, { slot: "routine" });
	const saved = restoreSubagents([{ type: "custom", customType: SUBAGENT_STATE_ENTRY, data: legacy } as SessionEntry]);
	check("restored Vibe tasks follow the migrated effort preference", saved[0].task.slot === "execution");
	await approve.shutdown();
	const restored = manager(async () => "Allow once");
	restored.restore(saved);
	const reloaded = await restored.continue(first.id, "after reload", () => "manual", ctx);
	const resumedPrompt = prompts.at(-1) ?? "";
	check("reload restores the ACP session, model and supervision instructions", reloaded.status === "idle" && reloaded.backend === "vibe"
		&& reloaded.model === model && saved[0]?.task.backend === "vibe" && saved[0]?.task.vibeModel === alias
		&& loaded.join() === "fake-vibe-session"
		&& resumedPrompt.startsWith("Task: after reload\n") && resumedPrompt.includes("**Blocked:**"));
	check("resuming without slot effort leaves the model's thinking setting alone", rows().filter((row) => row.configId === "thinking")
		.map((row) => row.value).join() === "low,medium,high");
	await restored.shutdown();
	preferences = { execution: { provider: "vibe", model: alias } };

	const interrupted = manager();
	const running = { ...saved[0]!.snapshot, status: "running" as const };
	interrupted.restore([
		{ ...saved[0]!, snapshot: running },
		{ ...saved[0]!, snapshot: { ...running, id: "before-session" }, vibeSessionId: undefined },
	]);
	check("interrupted Vibe recovery requires a saved ACP session ID", interrupted.status(first.id)[0]?.recoverable === true
		&& interrupted.status("before-session")[0]?.recoverable === false);
	await interrupted.shutdown();

	// Vibe maps model_stream_failed to an internal ACP error without structured details.
	scenario([{ error: { code: -32603, message: "Private upstream error text (502)", data: null } }]);
	const failing = manager();
	const [failed] = await failing.start([task()], cwd, ctx);
	const failureState = restoreSubagents([{ type: "custom", customType: SUBAGENT_STATE_ENTRY, data: subagentState(failing.persistedState()) } as SessionEntry]);
	check("unstructured ACP prompt errors use the generic provider failure without retrying", failed?.status === "failed"
		&& failed.failureKind === "provider" && failed.error === "vibe-acp request failed"
		&& failureState[0]?.snapshot.error === failed.error
		&& rows().filter((row) => row.promptText).length === 1 && !rows().some((row) => row.loadSessionId));
	await failing.shutdown();

	scenario(done, { loadPermission: true, configOptions: [
		select("mode", "mode", ["auto-approve", "ask"]), select("model", "model", [alias]),
	] });
	const reloadedFailure = manager(async () => "Allow once");
	reloadedFailure.restore(failureState);
	const status = reloadedFailure.status(failed!.id)[0];
	const resumed = await reloadedFailure.continue(failed!.id, "check existing work", () => "manual", ctx);
	const recoveryRows = rows();
	const recoveryPrompts = recoveryRows.filter((row) => row.promptText);
	check("a failed first Vibe turn can continue explicitly after reload", failed?.recoverable === true && status?.recoverable === true
		&& resumed.id === failed.id && resumed.status === "idle"
		&& recoveryRows.some((row) => row.loadSessionId === failureState[0]?.vibeSessionId)
		&& !recoveryRows.some((row) => "newSessionSystemPrompt" in row)
		&& recoveryPrompts.length === 1 && recoveryPrompts[0].promptText.startsWith("Task: check existing work\n")
		&& !recoveryPrompts[0].promptText.includes("/literal task"));
	const askIndex = recoveryRows.findIndex((row) => row.configId === "mode" && row.value === "ask");
	check("recovery cancels load permissions and sets ask mode before the new prompt",
		recoveryRows.some((row) => row.loadOutcome?.outcome === "cancelled")
		&& askIndex >= 0 && askIndex < recoveryRows.findIndex((row) => row.promptText));
	await reloadedFailure.shutdown();

	scenario(done, { loadError: "Session not found: fake-vibe-session" });
	const missingSession = manager();
	missingSession.restore(failureState);
	const missingRun = await missingSession.continue(failed!.id, "try missing session", () => "manual", ctx);
	check("session-not-found is an unrecoverable policy failure", missingRun.status === "failed" && missingRun.failureKind === "policy"
		&& missingRun.recoverable === false && missingRun.error === "saved vibe session is missing; this run cannot be resumed");

	scenario(done, { protocolVersion: 2 });
	const incompatible = manager();
	const [protocolFailure] = await incompatible.start([task()], cwd, ctx);
	const [cancelledFailure] = await incompatible.cancel(protocolFailure!.id);
	check("cancel preserves a protocol failure", protocolFailure?.failureKind === "protocol" && cancelledFailure?.status === "failed"
		&& cancelledFailure.error === protocolFailure.error && cancelledFailure.failureKind === "protocol");

	scenario(done, { configOptions: [select("mode", "mode", ["auto-approve"]), select("model", "model", [alias, otherAlias])] });
	const beforeUnsafeMode = prompts.length;
	const [unsafeMode] = await manager().start([task()], cwd, ctx);
	check("Vibe does not prompt or offer recovery if ask mode is unavailable", unsafeMode?.failureKind === "policy"
		&& !unsafeMode.recoverable && prompts.length === beforeUnsafeMode);

	scenario(done, { configOptions: [select("approval", "mode", ["auto-approve", "ask"])], ignoreConfigId: "approval" });
	const [ignoredAsk] = await manager().start([task()], cwd, ctx);
	check("Vibe fails closed if the peer does not enter advertised ask mode", ignoredAsk?.failureKind === "policy"
		&& ignoredAsk.error?.includes("did not enter ask mode") === true && prompts.length === beforeUnsafeMode
		&& rows().some((row) => row.configId === "approval" && row.value === "ask"));

	const chunk = (messageId: string | undefined, text: string) => ({ update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } } });
	scenario([chunk("old", "draft"), chunk("answer", "new"), { update: { sessionUpdate: "agent_thought_chunk" } },
		chunk(undefined, " final"), chunk("answer", " answer"),
		{ stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 3, cachedReadTokens: 2, totalTokens: 10 } }]);
	const [streamed] = await manager().start([task({ model: `vibe/${otherAlias}` })], cwd, ctx);
	check("an explicit alias is used in ACP and usage snapshots", streamed?.model === `vibe/${otherAlias}`
		&& rows().some((row) => row.configId === "model" && row.value === otherAlias));
	check("chunks accumulate by message ID, ignoring thoughts and appending chunks without IDs", streamed?.output === "new final answer");
	check("camelCase prompt response usage is counted", streamed?.usage.input === 5 && streamed.usage.output === 3
		&& streamed.usage.cacheRead === 2 && streamed.usage.totalTokens === 10);

	const usageUpdate = (promptTokens: number, completionTokens: number) => ({
		update: { sessionUpdate: "usage_update", _meta: { promptTokens, completionTokens } },
	});
	scenario([usageUpdate(3, 2), usageUpdate(7, 4), { stopReason: "end_turn" }]);
	const [synthesized] = await manager().start([task()], cwd, ctx);
	check("every cumulative update without totalTokens adds its input and output deltas", synthesized?.usage.input === 7
		&& synthesized.usage.output === 4 && synthesized.usage.totalTokens === 11);

	scenario([usageUpdate(3, 2), usageUpdate(7, 4), { stopReason: "end_turn" }], { aliases: [alias, otherAlias, flashAlias] });
	const [notional] = await manager().start([task({ model: `vibe/${flashAlias}` })], cwd, { ...ctx, modelRegistry: fakeRegistry } as ExtensionContext);
	check("Flash ACP usage without cost falls back to notional cost at pi registry prices", notional?.usage.cost.total !== undefined
		&& Math.abs(notional!.usage.cost.total - (7 * 0.21 + 4 * 0.6) / 1e6) < 1e-9);
	const mcpEnvRow = rows().find((row) => row.env?.VIBE_MCP_SERVERS);
	const mcpEnv = mcpEnvRow ? JSON.parse(mcpEnvRow.env.VIBE_MCP_SERVERS) : undefined;
	check("supervisor MCP server is declared via VIBE_MCP_SERVERS env with a year-long tool timeout",
		!!mcpEnv && mcpEnv[0]?.name === "pi-supervisor" && mcpEnv[0]?.tool_timeout_sec >= 365 * 24 * 3600);

	const invalid = manager();
	const [unknown] = await invalid.start([task({ model: "vibe/nope" })], cwd, ctx);
	check("unknown aliases fail with advertised aliases", unknown?.status === "failed" && !!unknown.error?.includes(`Advertised by vibe-acp: ${alias}`));

	scenario([...done]);
	let noRejection = "";
	afterPrompt = async () => {
		try { await mcp("request_human_review", { justification: "needed" }); }
		catch (error) { noRejection = (error as Error).message; }
	};
	const withoutRejection = manager();
	await withoutRejection.start([task()], cwd, ctx);
	check("escalation without a prior rejection is a tool error", noRejection === "Supervisor tool failed");
	await withoutRejection.shutdown();

	scenario([...call("c1", "printf original"), ...done]);
	const titles: string[] = [];
	const seenChoices: string[][] = [];
	let extraField = "", review = "", rejectEvaluations = 0;
	afterPrompt = async () => {
		try { await mcp("request_human_review", { justification: "needed", tool: "bash" }); }
		catch (error) { extraField = (error as Error).message; }
		review = await mcp("request_human_review", { justification: "needed" });
	};
	const escalation = manager(async (_ctx, title, choices) => {
		titles.push(title);
		seenChoices.push(choices);
		return title.includes("justification") ? "Approve once" : "Deny";
	}, async () => { rejectEvaluations++; return { decision: "reject", reason: "Needs review" }; });
	const [escalated] = await escalation.start([task(undefined, "auto")], cwd, ctx);
	await escalation.continue(escalated!.id, "retry", () => "auto", ctx);
	await escalation.continue(escalated!.id, "one more attempt", () => "auto", ctx);
	check("MCP escalation rejects the removed tool field", extraField === "Invalid tool arguments");
	check("An evaluator rejection permits one exact retry after human review, without a second dialog", escalated?.status === "idle"
		&& review.startsWith("Approved once") && rejectEvaluations === 2
		&& titles.length === 1 && titles[0]!.includes("approve escalated tool call?") && titles[0]!.includes("(evaluator)")
		&& titles[0]!.includes("tool: bash") && titles[0]!.includes("printf original") && titles[0]!.includes("Agent justification:")
		&& seenChoices[0]?.join() === "Approve once,Approve once + edit session guidance…,Approve once + load guidance preset…,Deny"
		&& outcomes().join() === "reject_once,allow_once,reject_once");
	await escalation.shutdown();

	scenario([...call("c1", "printf original"), ...done]);
	let resolveLate!: (choice: string) => void;
	const lateDialog = new Promise<string>((resolve) => { resolveLate = resolve; });
	let lateReview: Promise<string> | undefined;
	afterPrompt = () => { lateReview = mcp("request_human_review", { justification: "needed" }); return Promise.resolve(); };
	const late = manager(async () => await lateDialog, async () => ({ decision: "reject", reason: "Needs review" }));
	const [lateRun] = await late.start([task(undefined, "auto")], cwd, ctx);
	// The turn ended while the escalation dialog was still open; answer afterwards.
	resolveLate("Approve once");
	const lateResult = await lateReview!;
	const lateContinued = await late.continue(lateRun!.id, "retry", () => "auto", ctx);
	check("an approval given after the turn ended still permits one exact retry on continuation",
		lateRun?.status === "idle" && lateResult.startsWith("Approved once") && lateContinued?.status === "idle"
		&& outcomes().join() === "reject_once,allow_once");
	await late.shutdown();

	scenario([...call("c1", "printf original"), ...done]);
	const dedupeTitles: string[] = [];
	let resolveDedupe!: (choice: string) => void;
	const dedupeDialog = new Promise<string>((resolve) => { resolveDedupe = resolve; });
	let firstReview: Promise<string> | undefined, secondReview: Promise<string> | undefined;
	afterPrompt = async () => {
		firstReview = mcp("request_human_review", { justification: "one" });
		await new Promise((resolve) => setTimeout(resolve, 50)); // keep the turn open until the dialog opens
	};
	const dedup = manager(async (_ctx, title) => { dedupeTitles.push(title); return await dedupeDialog; },
		async () => ({ decision: "reject", reason: "Needs review" }));
	const [dedupRun] = await dedup.start([task(undefined, "auto")], cwd, ctx);
	while (dedupeTitles.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
	secondReview = mcp("request_human_review", { justification: "two" });
	await new Promise((resolve) => setTimeout(resolve, 30));
	resolveDedupe("Approve once");
	const [firstResult, secondResult] = await Promise.all([firstReview!, secondReview!]);
	check("repeat escalations for the same call share one dialog and one verdict",
		dedupRun?.status === "idle" && dedupeTitles.length === 1
		&& firstResult.startsWith("Approved once") && secondResult === firstResult);
	await dedup.shutdown();

	scenario([...call("c1", "printf original"), ...done]);
	let resolveTimed!: (choice: string) => void;
	const timedDialog = new Promise<string>((resolve) => { resolveTimed = resolve; });
	let timedReview: Promise<string> | undefined;
	let dialogSignal: AbortSignal | undefined;
	afterPrompt = () => { timedReview = mcp("request_human_review", { justification: "needed" }); return Promise.resolve(); };
	const timed = new SubagentManager({
		resolveVibeCommand: () => invocation, loadVibePreferences: () => preferences, programBudgetMs: 30,
		onApprovalRequest: async (requestCtx) => { dialogSignal = requestCtx.signal; return await timedDialog; },
		onEvaluateCall: async () => ({ decision: "reject", reason: "Needs review" }),
	});
	managers.push(timed);
	const [timedRun] = await timed.start([task(undefined, "auto")], cwd, ctx);
	await new Promise((resolve) => setTimeout(resolve, 90));
	resolveTimed("Approve once");
	const timedResult = await timedReview!;
	const timedContinued = await timed.continue(timedRun!.id, "retry", () => "auto", ctx);
	check("a program-budget timeout dismisses the dialog, marks the run, and records no grant",
		dialogSignal?.aborted === true && timedResult.startsWith("Approval was cancelled")
		&& timedContinued?.activity.some((entry: { message: string }) => entry.message.includes("timed out"))
		&& outcomes().join() === "reject_once,reject_once");
	await timed.shutdown();

	const piPrompt = resolveSubagentTask({ task: "t", model: "fake/fake-model" }, { cwd }).systemPrompt;
	const vibePrompt = task().systemPrompt;
	check("both prompts ask for text blockers and keep backend-specific approval instructions",
		vibePrompt.includes("**Blocked:**") && vibePrompt.includes("Do not call ask_user_question")
		&& vibePrompt.includes(VIBE_APPROVAL_SENTENCE) && piPrompt.includes("**Blocked:**")
		&& piPrompt.includes("route any approval request directly to the user"));

	scenario([...call("c1", "printf original"), ...done]);
	let resolveDeny!: (choice: string) => void;
	const denyDialog = new Promise<string>((resolve) => { resolveDeny = resolve; });
	let denyReview: Promise<string> | undefined;
	afterPrompt = () => { denyReview = mcp("request_human_review", { justification: "needed" }); return Promise.resolve(); };
	const deny = manager(async () => await denyDialog, async () => ({ decision: "reject", reason: "Needs review" }));
	const [denyRun] = await deny.start([task(undefined, "auto")], cwd, ctx);
	resolveDeny("Deny");
	const denyResult = await denyReview!;
	const denyContinued = await deny.continue(denyRun!.id, "retry", () => "auto", ctx);
	check("a late Deny records no grant", denyResult.startsWith("Denied by the user")
		&& outcomes().join() === "reject_once,reject_once");
	await deny.shutdown();

	scenario([...call("c1", "printf original"), ...done]);
	let resolveLateGuidance!: (choice: string) => void;
	const lateGuidanceDialog = new Promise<string>((resolve) => { resolveLateGuidance = resolve; });
	let lateGuidanceReview: Promise<string> | undefined, lateCommitted = "";
	afterPrompt = () => { lateGuidanceReview = mcp("request_human_review", { justification: "needed" }); return Promise.resolve(); };
	const lateGuidance = new SubagentManager({
		resolveVibeCommand: () => invocation, loadVibePreferences: () => preferences,
		onApprovalRequest: async () => await lateGuidanceDialog,
		onEvaluateCall: async () => ({ decision: "reject", reason: "Needs review" }),
		onGuidanceRequest: async (request) => { lateCommitted = JSON.stringify(request); return { text: "late guidance", revision: 1 }; },
	});
	managers.push(lateGuidance);
	const [lgRun] = await lateGuidance.start([task(undefined, "auto")], cwd, ctx);
	resolveLateGuidance(JSON.stringify({ action: "set", text: "late guidance", expectedRevision: 0 }));
	const lgResult = await lateGuidanceReview!;
	const lgContinued = await lateGuidance.continue(lgRun!.id, "retry", () => "auto", ctx);
	check("a guidance option answered after turn end is committed and still approves once",
		lgResult.startsWith("Approved once") && lateCommitted.includes("late guidance")
		&& outcomes().join() === "reject_once,allow_once");
	await lateGuidance.shutdown();

	scenario([...call("c1", "printf original"), ...done]);
	let guidanceReview = "", committed = "";
	afterPrompt = async () => {
		guidanceReview = await mcp("request_human_review", { justification: "needed" });
	};
	const guided = new SubagentManager({
		resolveVibeCommand: () => invocation,
		loadVibePreferences: () => preferences,
		onApprovalRequest: async (_ctx, title) =>
			title.includes("justification") ? JSON.stringify({ action: "set", text: "updated guidance", expectedRevision: 0 }) : "Deny",
		onEvaluateCall: async () => ({ decision: "reject", reason: "Needs review" }),
		onGuidanceRequest: async (request) => { committed = JSON.stringify(request); return { text: "updated guidance", revision: 1 }; },
	});
	managers.push(guided);
	const [guidedRun] = await guided.start([task(undefined, "auto")], cwd, ctx);
	check("A guidance option in the escalation dialog commits the guidance, then approves once",
		guidedRun?.status === "idle" && guidanceReview.startsWith("Approved once")
		&& committed.includes('"action":"set"') && committed.includes("updated guidance"));
	await guided.shutdown();

	const question = "Blocked: Which color should I use?";
	scenario([
		{ elicitation: { mode: "form", message: "Which color?", requestedSchema: { type: "object", properties: { color: { type: "string" } } } } },
		chunk("question", question), { stopReason: "end_turn" },
	]);
	let openedEditor = false;
	const questionCtx = { ...ctx, hasUI: true, ui: { ...ctx.ui, editor: async () => { openedEditor = true; return "Blue"; } } };
	const questionRun = manager();
	const [blocked] = await questionRun.start([task()], cwd, questionCtx);
	check("Vibe declines ACP forms without opening an editor and returns the text blocker as idle output",
		!openedEditor && rows().find((row) => row.elicitationResult)?.elicitationResult.action === "decline"
		&& blocked?.status === "idle" && blocked.output === question);
	const answer = "Use blue and continue";
	const answered = await questionRun.continue(blocked.id, answer, () => "manual", questionCtx);
	check("Vibe continuation sends the answer as a new turn in the same session",
		answered.id === blocked.id && answered.status === "idle" && answered.taskNumber === 2
		&& prompts.at(-1) === `Task: ${answer}` && rows().filter((row) => "newSessionSystemPrompt" in row).length === 1);
	await questionRun.shutdown();

	scenario([
		{ update: { sessionUpdate: "tool_call", toolCallId: "c1", _meta: { tool_name: "file_system.read_file" }, rawInput: { file_path: "private.txt" } } },
		{ permission: { toolCallId: "c1", options: opts } }, ...call("c2", "printf okay"), ...done,
	]);
	mkdirSync(join(cwd, "extensions"));
	writeFileSync(join(cwd, "extensions", "auto-approve.json"), JSON.stringify({ deny: [{ tool: "read", pattern: "^private\\.txt$" }] }));
	let prompted = false;
	const yolo = manager(async () => { prompted = true; return "Allow once"; });
	const [yoloRun] = await yolo.start([task(undefined, "yolo")], cwd, ctx);
	check("yolo keeps ACP permissions enabled and never allows a deny-list match", yoloRun?.status === "idle" && !prompted
		&& outcomes().join() === "reject_once,allow_once" && rows().some((row) => row.configId === "mode" && row.value === "ask"));
	await yolo.shutdown();

	scenario([...call("c1", "printf persist", [{ optionId: "allow_always_permanent", name: "Allow permanently", kind: "allow_always" }]), ...done]);
	let permanentChoices: string[] = [];
	const permanent = manager(async (_ctx, _title, choices) => { permanentChoices = choices; return undefined; });
	const [permanentRun] = await permanent.start([task(undefined, "yolo")], cwd, ctx);
	check("yolo sends a permanent-only approval to the dialog instead of auto-granting it", permanentRun?.status === "idle"
		&& permanentChoices.join() === "Allow permanently" && outcomes().join() === "cancelled");
	await permanent.shutdown();

	scenario([...call("c1", "printf cancel"), ...done], {
		cancelUsage: { promptTokens: 10, completionTokens: 3, cachedWriteTokens: 2 },
		termUsage: { _meta: { promptTokens: 11, completionTokens: 3 }, cost: { amount: 0.01 } },
	});
	let signalApproval!: (signal: AbortSignal) => void;
	let answerApproval!: (choice: string) => void;
	const approvalReady = new Promise<AbortSignal>((resolve) => { signalApproval = resolve; });
	const response = new Promise<string>((resolve) => { answerApproval = resolve; });
	const started: string[] = [];
	const finalized: { snapshot: SubagentSnapshot; delta: UsageTotals }[] = [];
	let notifyEnd: (() => void) | undefined;
	const callbacks: Pick<SubagentManagerOptions, "onTaskStart" | "onTaskEnd"> = {
		onTaskStart: (_snapshot, id) => started.push(id),
		onTaskEnd: (snapshot, delta) => { finalized.push({ snapshot, delta }); notifyEnd?.(); },
	};
	let finishPi!: (snapshot: SubagentSnapshot) => void;
	const piResult = new Promise<SubagentSnapshot>((resolve) => { finishPi = resolve; });
	const cancelled = new SubagentManager({
		invocation: { command: process.execPath, argsPrefix: [fileURLToPath(new URL("./fixtures/fake-rpc-child.mjs", import.meta.url))] },
		resolveVibeCommand: () => invocation, loadVibePreferences: () => preferences, ...callbacks,
		onTaskEnd(snapshot, delta) {
			if (snapshot.backend === "vibe") callbacks.onTaskEnd!(snapshot, delta);
			else finishPi(snapshot);
		},
		onApprovalRequest: async (requestCtx) => { signalApproval(requestCtx.signal!); return response; },
	});
	managers.push(cancelled);
	const toolSignal = new AbortController();
	const piTask = resolveSubagentTask({ task: "done", model: "fake/fake-model" }, { cwd, autoApproveMode: "manual" });
	const [accepted, piChild] = await cancelled.dispatch([task(), piTask], cwd, ctx, toolSignal.signal, "accept-cancel");
	toolSignal.abort();
	const dialogSignalAfterDispatch = await approvalReady;
	const piFinished = await piResult;
	check("Pi result arrives while a Vibe sibling waits for approval", piFinished.id === piChild?.id && piFinished.status === "idle");
	check("dispatched Vibe approval uses the task signal, not the dispatch signal", accepted?.status === "running"
		&& started.join() === "accept-cancel,accept-cancel" && cancelled.activeCount() === 1 && !dialogSignalAfterDispatch.aborted);
	const [aborted] = await cancelled.cancelActive();
	answerApproval("Allow once");
	check("Vibe cancellation dismisses its dialog and finalizes usage from the prompt response and process cleanup", aborted?.status === "cancelled"
		&& dialogSignalAfterDispatch.aborted && outcomes().join() === "cancelled" && finalized.length === 1
		&& finalized[0]?.snapshot.status === "cancelled" && finalized[0]?.delta.totalTokens === 14
		&& finalized[0]?.delta.cacheWrite === 2 && finalized[0]?.delta.cost.total === 0.01);
	const savedCancelled = cancelled.persistedState();
	await cancelled.shutdown();

	scenario([usageUpdate(12, 3), { stopReason: "end_turn" }]);
	const recoveredCancellation = new SubagentManager({ resolveVibeCommand: () => invocation, loadVibePreferences: () => preferences, ...callbacks });
	managers.push(recoveredCancellation);
	recoveredCancellation.restore(savedCancelled);
	const continuationEnd = new Promise<void>((resolve) => { notifyEnd = resolve; });
	await recoveredCancellation.dispatchContinue(accepted!.id, "recover", () => "manual", ctx, undefined, "recover-cancel");
	await continuationEnd;
	check("Vibe continuation after restore transfers only new usage", started.join() === "accept-cancel,accept-cancel,recover-cancel"
		&& finalized[1]?.snapshot.totalUsage.totalTokens === 15 && finalized[1]?.delta.totalTokens === 1);
	await recoveredCancellation.shutdown();

	// Vibe-backend approval decisions feed the parent's auto-approve stats, mirroring pi-backend.
	scenario([...call("c1", "printf auto allow"), ...call("c2", "printf persistent", opts.slice(1)), ...done]);
	let stats: string[] = [];
	const evalAllow = manager(undefined, async () => ({ decision: "allow", reason: "fine", source: "evaluator" as const }), (stat) => { stats.push(stat); });
	const [allowRun] = await evalAllow.start([task(undefined, "auto")], cwd, ctx);
	check("auto-mode evaluator approvals are recorded and never persistent", allowRun?.status === "idle"
		&& outcomes().join() === "allow_once,reject_once" && stats.includes("evaluatorAllows"));
	await evalAllow.shutdown();

	scenario([...call("c1", "printf auto list"), ...done]);
	stats = [];
	const listAllow = manager(undefined, async () => ({ decision: "allow", reason: "allow list", source: "list" as const }), (stat) => { stats.push(stat); });
	await listAllow.start([task(undefined, "auto")], cwd, ctx);
	check("auto-mode allow-list hit records no stat", outcomes().join() === "allow_once" && stats.length === 0);
	await listAllow.shutdown();

	scenario([...call("c1", "printf auto reject"), ...done]);
	stats = [];
	const evalReject = manager(undefined, async () => ({ decision: "reject", reason: "no", source: "evaluator" as const }), (stat) => { stats.push(stat); });
	await evalReject.start([task(undefined, "auto")], cwd, ctx);
	check("auto-mode evaluator reject records softRejections", outcomes().join() === "reject_once" && stats.join() === "softRejections");
	await evalReject.shutdown();

	scenario([...call("c1", "printf auto boom"), ...done]);
	stats = [];
	const evalThrow = manager(undefined, async () => { throw new Error("boom"); }, (stat) => { stats.push(stat); });
	await evalThrow.start([task(undefined, "auto")], cwd, ctx);
	check("a throwing evaluator records evaluatorFailures then softRejections", outcomes().join() === "reject_once"
		&& stats.join() === "evaluatorFailures,softRejections");
	await evalThrow.shutdown();

	scenario([...call("c1", "printf yolo stat"), ...done]);
	stats = [];
	let yoloDialogs = 0;
	const yoloStats = manager(async () => { yoloDialogs++; return "Allow once"; }, undefined, (stat) => { stats.push(stat); });
	await yoloStats.start([task(undefined, "yolo")], cwd, ctx);
	check("yolo auto-grant records no stat and opens no dialog", outcomes().join() === "allow_once" && yoloDialogs === 0 && stats.length === 0);
	await yoloStats.shutdown();

	scenario([...call("c1", "printf once"), ...call("c2", "printf once"), ...done]);
	stats = [];
	const dialogTwice = manager(async () => "Allow once", undefined, (stat) => { stats.push(stat); });
	await dialogTwice.start([task()], cwd, ctx);
	check("each human dialog approval records its own humanApprovals", outcomes().join() === "allow_once,allow_once"
		&& stats.join() === "humanApprovals,humanApprovals");
	await dialogTwice.shutdown();

	scenario([
		{ update: { sessionUpdate: "tool_call", toolCallId: "c1", _meta: { tool_name: "file_system.read_file" }, rawInput: { file_path: "private.txt" } } },
		{ permission: { toolCallId: "c1", options: opts } }, ...done,
	]);
	stats = [];
	const policyStats = manager(undefined, undefined, (stat) => { stats.push(stat); });
	await policyStats.start([task()], cwd, ctx);
	check("a deny-list block records no stat", outcomes().join() === "reject_once" && stats.length === 0);
	await policyStats.shutdown();

	scenario([...call("c1", "printf ask"), ...done]);
	stats = [];
	const humanApprove = manager(async () => "Allow once", undefined, (stat) => { stats.push(stat); });
	await humanApprove.start([task()], cwd, ctx);
	check("a human dialog approval records humanApprovals", outcomes().join() === "allow_once" && stats.join() === "humanApprovals");
	await humanApprove.shutdown();

	scenario([...call("c1", "printf ask"), ...done]);
	stats = [];
	const humanDeny = manager(async () => "Deny", undefined, (stat) => { stats.push(stat); });
	await humanDeny.start([task()], cwd, ctx);
	check("a human dialog denial records humanDenials", outcomes().join() === "reject_once" && stats.join() === "humanDenials");
	await humanDeny.shutdown();

	scenario([...call("c1", "printf ask"), ...done]);
	stats = [];
	const humanDismiss = manager(async () => undefined, undefined, (stat) => { stats.push(stat); });
	await humanDismiss.start([task()], cwd, ctx);
	check("a dismissed human dialog records no stat", outcomes().join() === "reject_once" && stats.length === 0);
	await humanDismiss.shutdown();

	scenario([...call("c1", "printf original"), ...done]);
	stats = [];
	const runIds: string[] = [];
	let statReview = "";
	afterPrompt = async () => { statReview = await mcp("request_human_review", { justification: "needed" }); };
	const escalate = manager(async (_ctx, title) => title.includes("justification") ? "Approve once" : "Deny",
		async () => ({ decision: "reject", reason: "Needs review", source: "evaluator" as const }),
		(stat, runId) => { stats.push(stat); runIds.push(runId); });
	const [escRun] = await escalate.start([task(undefined, "auto")], cwd, ctx);
	await escalate.continue(escRun!.id, "retry", () => "auto", ctx);
	check("escalation records escalations then humanApprovals, tagged with the run id; the allowOnce retry adds nothing",
		statReview.startsWith("Approved once") && outcomes().join() === "reject_once,allow_once"
		&& stats.join() === "softRejections,escalations,humanApprovals"
		&& runIds.length === 3 && runIds.every((id) => id === escRun!.id));
	await escalate.shutdown();

	scenario([...call("c1", "printf original"), ...done]);
	stats = [];
	let statDenyReview = "";
	afterPrompt = async () => { statDenyReview = await mcp("request_human_review", { justification: "needed" }); };
	const escalateDeny = manager(async (_ctx, title) => title.includes("justification") ? "Deny" : "Allow once",
		async () => ({ decision: "reject", reason: "Needs review", source: "evaluator" as const }),
		(stat) => { stats.push(stat); });
	await escalateDeny.start([task(undefined, "auto")], cwd, ctx);
	check("an escalated Deny records humanDenials", statDenyReview.startsWith("Denied by the user")
		&& outcomes().join() === "reject_once" && stats.join() === "softRejections,escalations,humanDenials");
	await escalateDeny.shutdown();

	function startup(probeInvocation?: VibeInvocation) {
		type Handler = (event: object, ctx: ExtensionContext) => unknown;
		const handlers = new Map<string, Handler>();
		const events = new EventEmitter();
		const notes: Array<[string, string | undefined]> = [];
		const catalogs: string[][] = [];
		events.on(VIBE_MODELS_CHANNEL, (aliases: string[]) => catalogs.push(aliases));
		const sessionCtx: ExtensionContext = {
			...ctx, cwd, mode: "rpc", sessionManager: SessionManager.inMemory(cwd), isIdle: () => true,
			ui: { ...ctx.ui, notify(message, kind) { notes.push([message, kind]); events.emit("notify"); } },
		};
		registerSubagents({
			registerTool() {}, registerCommand() {}, registerMessageRenderer() {}, registerShortcut() {},
			on: (event: string, handler: Handler) => handlers.set(event, handler), events,
		} as unknown as ExtensionAPI, probeInvocation);
		return {
			events, notes, catalogs,
			start: () => handlers.get("session_start")!({ type: "session_start", reason: "startup" }, sessionCtx),
			shutdown: () => handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, sessionCtx),
		};
	}

	scenario(done);
	const discovered = startup(invocation);
	try {
		const published = once(discovered.events, VIBE_MODELS_CHANNEL, { signal: AbortSignal.timeout(5_000) });
		await discovered.start();
		check("session startup does not wait for Vibe discovery", discovered.catalogs.length === 0);
		const [aliases] = await published;
		check("startup publishes aliases advertised by the injected ACP peer", aliases.join() === `${alias},${otherAlias}`
			&& discovered.notes.length === 0);
	} finally { await discovered.shutdown(); }

	scenario(done, { configOptions: [] });
	const broken = startup(invocation);
	try {
		const warned = once(broken.events, "notify", { signal: AbortSignal.timeout(5_000) });
		await broken.start();
		await warned;
		check("failed discovery warns without publishing a catalog", broken.notes.length === 1
			&& broken.notes[0]?.[1] === "warning" && broken.notes[0][0].includes("vibe-acp") && broken.catalogs.length === 0);
	} finally { await broken.shutdown(); }

	const path = process.env.PATH;
	process.env.PATH = cwd;
	try {
		const absent = startup();
		try {
			await absent.start();
			await new Promise<void>((resolve) => setImmediate(resolve));
			check("missing vibe-acp is silent", absent.notes.length === 0 && absent.catalogs.length === 0);
		} finally { await absent.shutdown(); }
		writeFileSync(join(cwd, "vibe"), "#!/bin/sh\n", { mode: 0o700 });
		const incomplete = startup();
		try {
			await incomplete.start();
			await new Promise<void>((resolve) => setImmediate(resolve));
			check("Vibe without vibe-acp warns", incomplete.notes[0]?.[1] === "warning" && incomplete.notes[0][0].includes("vibe-acp"));
		} finally { await incomplete.shutdown(); }
	} finally {
		if (path === undefined) delete process.env.PATH;
		else process.env.PATH = path;
	}
} finally {
	clearTimeout(timeout);
	if (inheritedSkills !== undefined) process.env.VIBE_SKILL_PATHS = inheritedSkills;
	await Promise.all(managers.map((runManager) => runManager.shutdown()));
	SupervisorMcpHost.prototype.mcpServerConfigEnv = hostConfigEnv;
	AcpClient.prototype.loadSession = originalLoad;
	AcpClient.prototype.prompt = originalPrompt;
	for (const [key, value] of Object.entries(originalEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(cwd, { recursive: true, force: true });
}

if (failures) process.exitCode = 1;
