import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import agentConfig, { formatDiagnostics, loadAgentConfig } from "./index.ts";
import { agentConfigPaths } from "./config.ts";

const temp = mkdtempSync(join(tmpdir(), "pi-agent-paths-"));
const home = join(temp, "home");
const previousHome = process.env.HOME;
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.HOME = home;
delete process.env.PI_CODING_AGENT_DIR;

try {
	const paths = agentConfigPaths();
	assert.equal(paths.root, join(home, ".pi/agent/AGENT_CONFIG.md"));

	process.env.PI_CODING_AGENT_DIR = "~/.pi-alt";
	assert.equal(agentConfigPaths().root, join(home, ".pi-alt/AGENT_CONFIG.md"));
	process.env.PI_CODING_AGENT_DIR = "~";
	assert.equal(agentConfigPaths().root, join(home, "AGENT_CONFIG.md"));
	process.env.PI_CODING_AGENT_DIR = join(temp, "agent");
	const alternate = agentConfigPaths();
	assert.equal(alternate.root, join(temp, "agent/AGENT_CONFIG.md"));

	const handlers = new Map<string, Function>();
	let command: any;
	agentConfig({
		on(event: string, handler: Function) { handlers.set(event, handler); },
		registerCommand(_name: string, definition: unknown) { command = definition; },
	} as unknown as ExtensionAPI);
	const ctx = { hasUI: true, ui: { notify(message: string) { diagnostics = message; } } };
	let diagnostics = "";
	assert.deepEqual(handlers.get("input")!({}, ctx), { action: "continue" });
	const sections = { other: "preserved" };
	const start = () => handlers.get("before_agent_start")!({ systemPromptOptions: { sections } });
	assert.equal(start(), undefined);
	assert.deepEqual(sections, { other: "preserved" });
	await command.handler("", ctx);
	assert.match(diagnostics, /status: absent \(optional\)/);

	mkdirSync(join(temp, "agent"), { recursive: true });
	writeFileSync(alternate.root, "instructions\n");
	assert.deepEqual(handlers.get("input")!({}, ctx), { action: "continue" });
	assert.equal(start(), undefined);
	assert.deepEqual(sections, { other: "preserved", global_user_instructions: "instructions" });
	await command.handler("", ctx);
	assert.match(diagnostics, /status: loaded/);

	writeFileSync(alternate.root, "@./missing.md\n");
	assert.deepEqual(handlers.get("input")!({}, ctx), { action: "handled" });
	assert.match(diagnostics, /Agent config blocked/);
	start();
	assert.deepEqual(sections, { other: "preserved" });
	await command.handler("", ctx);
	assert.match(diagnostics, /status: blocked/);
	const state = loadAgentConfig(alternate, home);
	assert.equal(state.ok, false);
	assert.match(formatDiagnostics(alternate, state), /error: /);
	console.log("all agent configuration path checks passed");
} finally {
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(temp, { recursive: true, force: true });
}
