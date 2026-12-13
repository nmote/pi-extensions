import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import subagents from "./index.ts";
import {
	clearSubagentModel,
	clearVibeModel,
	describeSubagentModelPolicy,
	formatModelRef,
	loadSubagentModels,
	pickSubagentModel,
	saveSubagentModel,
	saveSubagentEffort,
	saveVibeModel,
} from "./model-config.ts";

let failures = 0;
function check(name: string, condition: boolean): void {
	if (condition) console.log(`  ok  ${name}`);
	else {
		failures++;
		console.error(`FAIL  ${name}`);
	}
}

function pickerCtx(choice?: string) {
	const notifications: Array<{ message: string; level: string }> = [];
	let selectTitle = "";
	const models = [
		{ provider: "test", id: "tiny", name: "Tiny" },
		{ provider: "test", id: "small", name: "Small" },
	];

	return {
		ctx: {
			hasUI: true,
			mode: "rpc",
			ui: {
				select: async (title: string) => {
					selectTitle = title;
					return choice;
				},
				notify: (message: string, level: string) => notifications.push({ message, level }),
			},
			modelRegistry: {
				getAvailable: () => models,
				hasConfiguredAuth: () => true,
			},
		} as unknown as ExtensionContext,
		notifications,
		title: () => selectTitle,
	};
}

async function main(): Promise<void> {
	const temp = mkdtempSync(join(tmpdir(), "subagent-models-test-"));
	try {
		const path = join(temp, "subagent-models.json");
		check("config has no default slots", loadSubagentModels(path).routine === undefined && loadSubagentModels(path).complex === undefined);

		saveSubagentModel("routine", "anthropic", "claude-haiku-4-5", path);
		const saved = loadSubagentModels(path);
		check("routine slot persists", saved.routine?.provider === "anthropic" && saved.routine?.model === "claude-haiku-4-5");

		writeFileSync(path, JSON.stringify({ ...saved, basic: { provider: "test", model: "legacy" } }));
		check("legacy basic preference is ignored", !("basic" in loadSubagentModels(path)));
		saveSubagentModel("complex", "test", "reasoning", path);
		const both = loadSubagentModels(path);
		check("saving a second slot preserves the first", both.complex?.model === "reasoning" && both.routine?.model === "claude-haiku-4-5");

		saveSubagentEffort("complex", "off", path);
		check("effort off persists", loadSubagentModels(path).complex?.thinkingLevel === "off");
		saveSubagentModel("complex", "test", "replacement", path);
		check("model replacement preserves effort", loadSubagentModels(path).complex?.thinkingLevel === "off");
		saveSubagentEffort("complex", undefined, path);
		check("clearing effort preserves the model", loadSubagentModels(path).complex?.thinkingLevel === undefined && loadSubagentModels(path).complex?.model === "replacement");

		writeFileSync(path, JSON.stringify({ ...loadSubagentModels(path), complex: { provider: "test", model: "reasoning", thinkingLevel: "invalid" } }));
		check("invalid effort preserves a valid model", loadSubagentModels(path).complex?.model === "reasoning" && loadSubagentModels(path).complex?.thinkingLevel === undefined);
		saveSubagentEffort("complex", "high", path);
		clearSubagentModel("complex", path);
		const cleared = loadSubagentModels(path);
		check("clear removes only the complex slot", cleared.complex === undefined && cleared.routine?.model === "claude-haiku-4-5");

		const beforeVibe = { ...cleared, other: true };
		writeFileSync(path, JSON.stringify(beforeVibe));
		saveVibeModel("vibe-large", path);
		check("Vibe alias round-trips without replacing slot preferences", loadSubagentModels(path).vibeModel === "vibe-large" && loadSubagentModels(path).routine?.model === cleared.routine?.model);
		clearVibeModel(path);
		check("clearing the Vibe alias leaves other fields intact", loadSubagentModels(path).vibeModel === undefined && JSON.stringify(JSON.parse(readFileSync(path, "utf8"))) === JSON.stringify(beforeVibe));

		writeFileSync(path, JSON.stringify({ routine: { provider: 1 }, complex: { model: "missing-provider" }, vibeModel: "" }));
		const invalid = loadSubagentModels(path);
		check("invalid config fields are ignored", invalid.routine === undefined && invalid.complex === undefined && invalid.vibeModel === undefined);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}

	check("formatModelRef joins provider and model", formatModelRef({ provider: "test", model: "tiny" }) === "test/tiny");

	const none = describeSubagentModelPolicy({});
	const defaultSlots = "routine tasks -> the session model; complex tasks -> the session model (omit model)";
	check("policy without Vibe keeps the original text and guidelines",
		none.text === `Preferred subagent models (advisory, not binding): ${defaultSlots}. Pass the recommended thinkingLevel explicitly when it fits. An explicit user request for a model or thinking level always overrides these.` &&
		none.guidelines.length === 1 &&
		none.guidelines[0] === `Prefer the user's subagent model preferences when they fit: ${defaultSlots.replace(";", ",")}. These are advisory; pass the recommended thinkingLevel explicitly when it fits, and honor an explicit user request for a model or thinking level first.`);

	const routine = { provider: "vibe", model: "old-alias", thinkingLevel: "high" } as const;
	const vibePolicy = describeSubagentModelPolicy({ routine, vibeModel: "vibe-large" });
	const vibeLine = "routine tasks -> vibe backend (model from /vibe-subagent-model = `vibe-large`, effort high) — call subagent with backend:'vibe', never model";
	check("Vibe policy uses the live alias and slot effort on both surfaces", vibePolicy.text.includes(vibeLine) && vibePolicy.guidelines.some((line) => line.includes(vibeLine)) && !vibePolicy.text.includes("old-alias"));
	for (const [config, setting] of [
		[{ routine }, "unset — run /vibe-subagent-model"],
		[{ vibeModel: "vibe-large" }, "`vibe-large`"],
	] as const) {
		const policy = describeSubagentModelPolicy(config);
		check(`Vibe policy surfaces ${setting}`, policy.text.includes(`Vibe model: ${setting}`) && policy.guidelines.some((line) => line.includes(`Vibe model: ${setting}`)));
	}

	const configured = describeSubagentModelPolicy({ routine: { provider: "test", model: "tiny" } });
	check("configured slots replace the session model", configured.text.includes("routine tasks -> test/tiny"));
	check("complex tasks use the session model when unset", configured.text.includes("complex tasks -> the session model (omit model)"));
	const complexPolicy = describeSubagentModelPolicy({ complex: { provider: "test", model: "reasoning" } });
	check("complex preference appears in both policy surfaces with an explicit-user override", complexPolicy.text.includes("complex tasks -> test/reasoning") && complexPolicy.guidelines[0].includes("complex tasks -> test/reasoning") && complexPolicy.guidelines[0].includes("explicit user request"));

	const pickDir = mkdtempSync(join(tmpdir(), "subagent-models-pick-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = pickDir;
	try {
		const first = pickerCtx("test/tiny");
		const picked = await pickSubagentModel(first.ctx, "routine");
		check("pickSubagentModel persists the chosen slot", picked?.id === "tiny" && loadSubagentModels().routine?.model === "tiny");
		check("pickSubagentModel shows a slot-specific title", first.title().includes("routine"));

		const again = pickerCtx("test/small");
		await pickSubagentModel(again.ctx, "routine");
		check("re-picking includes the current value in the title", again.title().includes("current: test/tiny"));
		check("re-picking replaces the saved choice", loadSubagentModels().routine?.model === "small");

		const tools = new Map<string, any>();
		const commands = new Map<string, any>();
		const pi = {
			registerTool(tool: any) { tools.set(tool.name, tool); },
			registerCommand(name: string, command: any) { commands.set(name, command); },
			registerMessageRenderer() {}, registerShortcut() {},
			on() {},
			events: { emit() {} },
		} as unknown as ExtensionAPI;
		subagents(pi);
		const command = commands.get("subagent-models");
		const picker = pickerCtx("test/tiny");
		await command.handler("", picker.ctx);
		check("command shows an unset complex slot", picker.notifications.at(-1)?.message.includes("Complex subagent model: not set (session model)") === true);
		await command.handler("complex effort medium", picker.ctx);
		check("effort requires a model", picker.notifications.at(-1)?.level === "error" && loadSubagentModels().complex === undefined);
		await command.handler("complex", picker.ctx);
		check("command picker saves the complex slot", loadSubagentModels().complex?.model === "tiny" && picker.title().includes("complex"));
		check("command refreshes tool guidance after selection", tools.get("subagent")?.description.includes("complex tasks -> test/tiny") && tools.get("subagent")?.promptGuidelines.some((line: string) => line.includes("complex tasks -> test/tiny")));
		await command.handler("", picker.ctx);
		check("command displays the selected complex model", picker.notifications.at(-1)?.message.includes("Complex subagent model: test/tiny") === true);

		const reloadedTools = new Map<string, any>();
		subagents({ ...pi, registerTool(tool: any) { reloadedTools.set(tool.name, tool); } } as ExtensionAPI);
		check("reloading retains the complex preference in tool guidance", reloadedTools.get("subagent")?.description.includes("complex tasks -> test/tiny"));

		await command.handler("complex effort medium", picker.ctx);
		check("effort command persists and refreshes both policy surfaces", loadSubagentModels().complex?.thinkingLevel === "medium" && tools.get("subagent")?.description.includes("test/tiny (thinkingLevel: medium)") && tools.get("subagent")?.promptGuidelines.some((line: string) => line.includes("test/tiny (thinkingLevel: medium)")));
		await command.handler("", picker.ctx);
		check("summary displays effort", picker.notifications.at(-1)?.message.includes("test/tiny (thinkingLevel: medium)") === true);
		for (const args of ["basic", "basic clear", "basic effort high", "complex effort", "complex effort invalid", "complex effort high extra", "complex clear extra"]) {
			await command.handler(args, picker.ctx);
			check(`rejects malformed command: ${args}`, picker.notifications.at(-1)?.level === "error" && loadSubagentModels().complex?.thinkingLevel === "medium");
		}
		await command.handler("complex effort clear", picker.ctx);
		check("effort clear keeps model and refreshes guidance", loadSubagentModels().complex?.model === "tiny" && loadSubagentModels().complex?.thinkingLevel === undefined && !tools.get("subagent")?.description.includes("thinkingLevel: medium"));
		await command.handler("complex effort high", picker.ctx);
		await command.handler("complex clear", picker.ctx);
		check("command clearing complex keeps other slots", loadSubagentModels().complex === undefined && loadSubagentModels().routine?.model === "small");
		check("clearing restores the session-model guidance", tools.get("subagent")?.description.includes("complex tasks -> the session model (omit model)"));

		const unsetVibe = pickerCtx("vibe/");
		check("selecting Vibe without an alias fails without changing the slot", await pickSubagentModel(unsetVibe.ctx, "routine") === undefined &&
			unsetVibe.notifications.at(-1)?.message === "Set the vibe model first with /vibe-subagent-model" &&
			unsetVibe.notifications.at(-1)?.level === "error" && loadSubagentModels().routine?.model === "small");
		saveVibeModel("vibe-large");
		saveSubagentEffort("routine", "high");
		const pickedVibe = await pickSubagentModel(pickerCtx("vibe/vibe-large").ctx, "routine");
		const savedVibe = loadSubagentModels();
		check("selecting Vibe persists the alias snapshot and preserves effort", pickedVibe?.provider === "vibe" && pickedVibe.id === "vibe-large" &&
			savedVibe.routine?.provider === "vibe" && savedVibe.routine.model === "vibe-large" && savedVibe.routine.thinkingLevel === "high" && savedVibe.vibeModel === "vibe-large");
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(pickDir, { recursive: true, force: true });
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
