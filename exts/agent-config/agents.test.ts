import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverAgents } from "./agents.ts";

let failures = 0;
function check(name: string, condition: boolean): void {
	if (condition) console.log(`  ok  ${name}`);
	else {
		failures++;
		console.error(`FAIL  ${name}`);
	}
}

const dir = mkdtempSync(join(tmpdir(), "pi-agent-backend-"));
try {
	for (const [name, backend] of [["vibe", 'backend: "vibe"\n'], ["pi", "backend: pi\n"], ["invalid", "backend: bogus\n"], ["empty", "backend:\n"], ["default", ""]]) {
		writeFileSync(join(dir, `${name}.md`), `---\nname: ${name}\n${backend}description: Example agent\n---\nWork\n`);
	}
	const { definitions, errors } = discoverAgents(dir);
	const byName = new Map(definitions.map((definition) => [definition.name, definition]));
	check("quoted Vibe and unquoted Pi backends parse", byName.get("vibe")?.backend === "vibe" && byName.get("pi")?.backend === "pi");
	check("missing or empty backend is undefined", ["default", "empty"].every((name) => byName.has(name) && byName.get(name)?.backend === undefined));
	check("invalid backend produces a discovery error", !byName.has("invalid") && errors.length === 1 && errors[0] === 'invalid.md: invalid frontmatter: backend must be "pi" or "vibe"');
} finally {
	rmSync(dir, { recursive: true, force: true });
}
if (failures) process.exit(1);
