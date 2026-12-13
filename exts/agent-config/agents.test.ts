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

const dir = mkdtempSync(join(tmpdir(), "pi-agent-model-"));
try {
	writeFileSync(join(dir, "vibe.md"), '---\nname: vibe\ndescription: Example agent\nmodel: "vibe/my-alias"\nbackend: bogus\n---\nWork\n');
	const { definitions: [agent], errors } = discoverAgents(dir);
	check("frontmatter keeps the qualified model and ignores backend", agent?.model === "vibe/my-alias" && !("backend" in agent) && errors.length === 0);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
if (failures) process.exit(1);
