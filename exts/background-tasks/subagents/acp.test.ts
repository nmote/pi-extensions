import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mock } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	AcpClient, createAcpLineParser, encodeAcpMessage, findConfigOption, outcomeForOptionId,
	resolveVibeAcpCommand, selectOptionValues, type AcpPermissionRequest,
} from "./acp.ts";

let failures = 0;
function check(name: string, condition: boolean): void {
	if (condition) console.log(`  ok  ${name}`);
	else {
		failures++;
		console.error(`FAIL  ${name}`);
	}
}

const frames: unknown[] = [];
const parser = createAcpLineParser((message) => frames.push(message));
const message = { text: "雪\nnext line" };
const frame = Buffer.from(encodeAcpMessage(message));
const split = frame.indexOf(Buffer.from("雪")) + 1;
parser.push("\nnot JSON\n");
parser.push(frame.subarray(0, split));
parser.push(frame.subarray(split, -1));
check("partial lines are buffered", frames.length === 0);
parser.push(frame.subarray(-1));
parser.end();
check("framing preserves split UTF-8 and escaped newlines", JSON.stringify(frames) === JSON.stringify([message]));
const stringify = JSON.stringify;
let rejectedMultiline = false;
try {
	JSON.stringify = () => "{\n}";
	encodeAcpMessage({});
} catch {
	rejectedMultiline = true;
} finally {
	JSON.stringify = stringify;
}
check("a literal newline in the serialized frame is rejected", rejectedMultiline);

const dir = mkdtempSync(join(tmpdir(), "pi-acp-test-"));
const fixture = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
const scenarioPath = join(dir, "scenario.json");
const logPath = join(dir, "log.jsonl");
let permission: AcpPermissionRequest | undefined;
let onSecondPermission: (() => void) | undefined;
let exits = 0;
const updates: string[] = [];
const client = new AcpClient({
	command: process.execPath,
	args: [fixture],
	cwd: dir,
	env: { FAKE_ACP_SCENARIO: scenarioPath, FAKE_ACP_LOG: logPath },
	requestTimeoutMs: 3000,
	handlers: {
		onUpdate: ({ update }) => { updates.push(update.toolCallId); },
		async onPermissionRequest(req) {
			permission = req;
			if (onSecondPermission) {
				onSecondPermission();
				return new Promise(() => {});
			}
			return outcomeForOptionId(req.options, updates.includes(req.toolCallId) ? "allow_once" : undefined);
		},
		onExit: () => { exits++; },
	},
});

try {
	let hint = "";
	try { resolveVibeAcpCommand({ PATH: dir }); } catch (error) { hint = (error as Error).message; }
	check("missing command explains how to install Mistral Vibe", /Mistral Vibe.*vibe-acp.*PATH/.test(hint));
	const executable = join(dir, "vibe-acp");
	writeFileSync(executable, "#!/bin/sh\n");
	chmodSync(executable, 0o700);
	check("executable vibe-acp is resolved from PATH", resolveVibeAcpCommand({ PATH: dir }) === executable);

	writeFileSync(scenarioPath, JSON.stringify({ loadError: `Session not found: ${"x".repeat(600)}`, script: [
		{ update: { sessionUpdate: "tool_call", toolCallId: "test-tool" } },
		{ permission: { toolCallId: "test-tool" } },
		{ stopReason: "end_turn" },
	] }));
	const initialized = await client.start();
	check("initialize negotiates ACP v1", initialized.protocolVersion === 1);
	const session = await client.newSession({ cwd: dir });
	const model = findConfigOption(session.configOptions, { category: "model" });
	check("new session returns model config and aliases", session.sessionId === "fake-vibe-session"
		&& selectOptionValues(model).join(",") === "mistral-large-4-0,mistral-medium-latest");
	const config = await client.setConfigOption(session.sessionId, "model", "mistral-medium-latest");
	check("set config option updates current value", findConfigOption(config, { id: "model" })?.currentValue === "mistral-medium-latest");
	let unknown: unknown;
	try { await client.setConfigOption(session.sessionId, "model", "missing"); } catch (error) { unknown = error; }
	check("unknown alias reports available aliases and the error code", unknown instanceof Error
		&& "code" in unknown && unknown.code === -32602 && /Available: mistral-large-4-0, mistral-medium-latest/.test(unknown.message));

	let longError: unknown;
	try { await client.loadSession({ sessionId: session.sessionId, cwd: dir }); } catch (error) { longError = error; }
	check("peer error retains the code and message prefix within the diagnostic limit", longError instanceof Error
		&& "code" in longError && longError.code === -32602 && longError.message.startsWith("Session not found:") && longError.message.length === 500);

	const result = await client.prompt(session.sessionId, "test");
	check("prompt permission handler sees the tool call id and options", result.stopReason === "end_turn"
		&& permission?.toolCallId === "test-tool" && permission.sessionId === session.sessionId);
	const rows = () => readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	check("preceding update is dispatched before permission and the selected option is sent", rows().some((row) => row.outcome?.optionId === "allow_once"));
	check("unknown option IDs fail closed", outcomeForOptionId(permission?.options ?? [], "unknown").outcome === "cancelled");

	const waiting = new Promise<void>((resolve) => { onSecondPermission = resolve; });
	const prompt = client.prompt(session.sessionId, "cancel this");
	await Promise.race([waiting, prompt]);
	await client.cancelSession(session.sessionId);
	check("cancel resolves prompt without waiting for the permission handler", (await prompt).stopReason === "cancelled");
	check("cancel answers pending permission with cancelled outcome", rows().some((row) => row.outcome?.outcome === "cancelled"));
} finally {
	await client.stop();
	rmSync(dir, { recursive: true, force: true });
}
check("onExit fires once", exits === 1);

// session/prompt carries no deadline by default: a permission answer arriving after
// the former 30-minute prompt deadline must still resolve the prompt.
const slowDir = mkdtempSync(join(tmpdir(), "pi-acp-test-"));
const slowScenario = join(slowDir, "scenario.json");
writeFileSync(slowScenario, JSON.stringify({ script: [
	{ permission: { toolCallId: "slow-tool" } },
	{ stopReason: "end_turn" },
] }));
let answerPermission: (() => void) | undefined;
const slowClient = new AcpClient({
	command: process.execPath,
	args: [fixture],
	cwd: slowDir,
	env: { FAKE_ACP_SCENARIO: slowScenario },
	handlers: {
		onPermissionRequest: (req) => new Promise((resolve) => {
			answerPermission = () => resolve(outcomeForOptionId(req.options, "allow_once"));
		}),
	},
});
try {
	await slowClient.start();
	const slowSession = await slowClient.newSession({ cwd: slowDir });
	mock.timers.enable({ apis: ["setTimeout"] });
	const slowPrompt = slowClient.prompt(slowSession.sessionId, "slow task");
	let slowError: unknown;
	slowPrompt.catch((error) => { slowError = error; });
	while (!answerPermission) await new Promise((resolve) => setImmediate(resolve));
	mock.timers.tick(31 * 60_000); // past the former 30-minute prompt deadline
	await new Promise((resolve) => setImmediate(resolve));
	check("no prompt deadline while a permission request awaits a human", slowError === undefined);
	answerPermission!();
	check("prompt resolves after a >30-minute human wait", (await slowPrompt).stopReason === "end_turn");
} finally {
	mock.timers.reset();
	await slowClient.stop();
	rmSync(slowDir, { recursive: true, force: true });
}

// An explicit requestTimeoutMs still bounds session/prompt.
const boundedDir = mkdtempSync(join(tmpdir(), "pi-acp-test-"));
const boundedScenario = join(boundedDir, "scenario.json");
writeFileSync(boundedScenario, JSON.stringify({ script: [{ permission: { toolCallId: "stuck-tool" } }] }));
const boundedClient = new AcpClient({
	command: process.execPath,
	args: [fixture],
	cwd: boundedDir,
	env: { FAKE_ACP_SCENARIO: boundedScenario },
	requestTimeoutMs: 3_000,
	handlers: { onPermissionRequest: () => new Promise(() => {}) },
});
try {
	await boundedClient.start();
	const boundedSession = await boundedClient.newSession({ cwd: boundedDir });
	mock.timers.enable({ apis: ["setTimeout"] });
	let boundedError: unknown;
	boundedClient.prompt(boundedSession.sessionId, "stuck task").catch((error) => { boundedError = error; });
	mock.timers.tick(3_001);
	await new Promise((resolve) => setImmediate(resolve));
	check("explicit requestTimeoutMs still bounds session/prompt", boundedError instanceof Error
		&& /Timed out waiting for ACP response to session\/prompt/.test(boundedError.message));
} finally {
	mock.timers.reset();
	await boundedClient.stop();
	rmSync(boundedDir, { recursive: true, force: true });
}

if (failures) process.exitCode = 1;
