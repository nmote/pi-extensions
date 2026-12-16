/**
 * Smoke tests for sandbox config loading, strict validation and import
 * merging. Run with:
 *   ./scripts/test exts/sandbox
 */

import { lstatSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSandboxConfig, sandboxConfigPath } from "./config.ts";

let failures = 0;
function check(name: string, cond: boolean): void {
	if (cond) console.log(`  ok  ${name}`);
	else {
		failures++;
		console.error(`FAIL  ${name}`);
	}
}

function expectError(name: string, run: () => unknown, expected: string): void {
	try {
		run();
		check(name, false);
	} catch (error) {
		check(name, error instanceof Error && error.message.includes(expected));
	}
}

const temp = mkdtempSync(join(tmpdir(), "pi-sandbox-config-test-"));
const files = join(temp, "files");
mkdirSync(files, { recursive: true });

const file = (name: string, content: string): string => {
	const path = join(files, name);
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content);
	return path;
};

const disabled = { enabled: false, readRoots: [], writeRoots: [], denyReadRoots: [] };

try {
	// Missing file: disabled by default.
	check("missing file is disabled by default", JSON.stringify(loadSandboxConfig(join(files, "absent.json"))) === JSON.stringify(disabled));

	// Agent-dir path honors PI_CODING_AGENT_DIR.
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.PI_CODING_AGENT_DIR = join(files, "agent");
		check("config path lives under the agent dir", sandboxConfigPath() === join(files, "agent", "extensions", "sandbox.json"));
		check("missing agent-dir config is disabled", loadSandboxConfig().enabled === false);
		mkdirSync(join(files, "agent", "extensions"), { recursive: true });
		writeFileSync(sandboxConfigPath(), JSON.stringify({ enabled: true, readRoots: ["/a"], writeRoots: ["/b"], denyReadRoots: ["/c"] }));
		const loaded = loadSandboxConfig();
		check("agent-dir config loads", loaded.enabled === true && loaded.readRoots.join() === "/a" && loaded.writeRoots.join() === "/b" && loaded.denyReadRoots.join() === "/c");
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	}

	// enabled is required and must be a boolean.
	check("full config parses", loadSandboxConfig(file("full.json", '{"enabled":true,"readRoots":["/r"],"writeRoots":["/w"],"denyReadRoots":["/d"]}')) !== undefined);
	expectError("enabled is required", () => loadSandboxConfig(file("no-enabled.json", '{"readRoots":["/r"]}')), '"enabled" is required');
	expectError("enabled must be a boolean", () => loadSandboxConfig(file("bad-enabled.json", '{"enabled":"yes"}')), '"enabled" must be a boolean');
	expectError("enabled null is invalid", () => loadSandboxConfig(file("null-enabled.json", '{"enabled":null}')), '"enabled" must be a boolean');

	// Strict schema.
	expectError("unknown key rejected", () => loadSandboxConfig(file("unknown.json", '{"enabled":true,"surprise":1}')), 'unsupported config key "surprise"');
	expectError("readRoots must be string array", () => loadSandboxConfig(file("bad-roots.json", '{"enabled":true,"readRoots":"/r"}')), '"readRoots" must be an array of strings');
	expectError("root entries must be strings", () => loadSandboxConfig(file("bad-root-entry.json", '{"enabled":true,"writeRoots":[42]}')), '"writeRoots" must be an array of strings');
	expectError("non-object config rejected", () => loadSandboxConfig(file("array.json", "[1,2]")), "config must be a JSON object");
	expectError("invalid JSON rejected", () => loadSandboxConfig(file("broken.json", "{oops")), "could not parse");
	const dangling = join(files, "dangling.json");
	symlinkSync(join(files, "absent-target.json"), dangling);
	expectError("dangling config throws", () => loadSandboxConfig(dangling), "Cannot read imported file");
	check("dangling config still exists (never overwritten)", lstatSync(dangling).isSymbolicLink());

	// Imports: concatenated lists, scalar override, dedup, cycles, depth.
	const base = file("import-base.json", JSON.stringify({ enabled: false, readRoots: ["/base-r"], writeRoots: ["/base-w"], denyReadRoots: ["/base-d"] }));
	const local = file("import-local.json", JSON.stringify({ imports: ["./import-base.json"], enabled: true, readRoots: ["/local-r"] }));
	const merged = loadSandboxConfig(local);
	check(
		"imports concatenate lists imports-first and override enabled",
		merged.enabled === true && JSON.stringify(merged.readRoots) === JSON.stringify(["/base-r", "/local-r"]) &&
			JSON.stringify(merged.writeRoots) === JSON.stringify(["/base-w"]) && JSON.stringify(merged.denyReadRoots) === JSON.stringify(["/base-d"]),
	);
	check("imports directive drops out of the effective config", !("imports" in merged));

	const inherited = loadSandboxConfig(file("inherit.json", JSON.stringify({ imports: ["./import-base.json"] })));
	check("enabled inherits from imports", inherited.enabled === false && inherited.readRoots.join() === "/base-r");

	file("diamond/d.json", JSON.stringify({ readRoots: ["/d"] }));
	file("diamond/b.json", JSON.stringify({ imports: ["./d.json"] }));
	file("diamond/c.json", JSON.stringify({ imports: ["./d.json"] }));
	const diamond = loadSandboxConfig(file("diamond/a.json", JSON.stringify({ imports: ["./b.json", "./c.json"], enabled: true })));
	check("diamond imports merge once", JSON.stringify(diamond.readRoots) === JSON.stringify(["/d"]));

	expectError("unknown builtin rejected", () => loadSandboxConfig(file("builtin.json", '{"enabled":true,"imports":["builtin:defaults"]}')), "unknown builtin import");
	expectError("missing import", () => loadSandboxConfig(file("missing-import.json", '{"enabled":true,"imports":["./absent.json"]}')), "Cannot read imported file");
	expectError("imports must be an array", () => loadSandboxConfig(file("imports-scalar.json", '{"enabled":true,"imports":"./import-base.json"}')), "array of path strings");
	expectError("import entries must be strings", () => loadSandboxConfig(file("imports-num.json", '{"enabled":true,"imports":[7]}')), "array of path strings");
	expectError("direct cycle", () => loadSandboxConfig(file("cycle-a.json", '{"enabled":true,"imports":["./cycle-a.json"]}')), "cycle detected");
	file("cycle-b.json", '{"imports":["./cycle-a.json"]}');
	expectError("indirect cycle", () => loadSandboxConfig(file("cycle-a2.json", '{"enabled":true,"imports":["./cycle-b.json"]}')), "cycle detected");
	file("bad-leaf.json", '{"nope":true}');
	expectError("invalid imported file throws", () => loadSandboxConfig(file("bad-imported2.json", '{"enabled":true,"imports":["./bad-leaf.json"]}')), "unsupported config key");

	const depthRoot = file("depth/d0.json", '{"enabled":true,"imports":["./d1.json"]}');
	for (let i = 1; i <= 10; i++) file(`depth/d${i}.json`, JSON.stringify({ imports: [`./d${i + 1}.json`] }));
	expectError("maximum depth", () => loadSandboxConfig(depthRoot), "maximum depth");

	// Absolute import specifiers work too.
	const absolute = loadSandboxConfig(file("absolute-import.json", JSON.stringify({ imports: [base], enabled: true })));
	check("absolute import specifier resolves", absolute.readRoots.join() === "/base-r");
} finally {
	rmSync(temp, { recursive: true, force: true });
}

if (failures > 0) {
	console.error(`\n${failures} check(s) failed`);
	process.exit(1);
}
console.log("\nall checks passed");
