import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DefaultResourceLoader, formatSkillsForPrompt, SettingsManager } from "@earendil-works/pi-coding-agent";

const cwd = mkdtempSync(join(tmpdir(), "pi-skills-"));
try {
	const root = resolve(import.meta.dirname, "..");
	const loader = new DefaultResourceLoader({
		cwd, agentDir: cwd, noExtensions: true,
		settingsManager: SettingsManager.inMemory({ packages: [root] }),
	});
	await loader.reload();
	const prompt = formatSkillsForPrompt(loader.getSkills().skills);
	assert.ok(!loader.getSkills().skills.some(skill => skill.name === "bakery"), "Bakery requires interactive discovery");
	for (const name of ["thorough", "implementation-reviewer"]) {
		assert.ok(prompt.includes(join(root, "skills", name, "SKILL.md")), `${name} missing from package skills`);
	}
} finally { rmSync(cwd, { recursive: true, force: true }); }
