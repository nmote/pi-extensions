import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import subagents from "./index.ts";
import {
	clearSubagentModel,
	describeSubagentModelPolicy,
	formatModelRef,
	loadSubagentModels,
	pickSubagentModel,
	saveSubagentModel,
	saveSubagentEffort,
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
	let selectOptions: string[] = [];
	const models = [
		{ provider: "test", id: "tiny", name: "Tiny" },
		{ provider: "test", id: "small", name: "Small" },
	];

	return {
		ctx: {
			hasUI: true,
			mode: "rpc",
			ui: {
				select: async (title: string, options: string[]) => {
					selectTitle = title;
					selectOptions = options;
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
		options: () => selectOptions,
	};
}

async function main(): Promise<void> {
	const temp = mkdtempSync(join(tmpdir(), "subagent-models-test-"));
	try {
		const path = join(temp, "subagent-models.json");
		check("config has no default slots", loadSubagentModels(path).execution === undefined && loadSubagentModels(path).judgment === undefined);

		writeFileSync(path, JSON.stringify({
			routine: { provider: "vibe", model: "small", thinkingLevel: "low" },
			complex: { provider: "test", model: "reasoning", thinkingLevel: "high" },
		}));
		const saved = loadSubagentModels(path);
		check("legacy slots retain models and effort", saved.execution?.model === "small" && saved.execution.thinkingLevel === "low"
			&& saved.judgment?.model === "reasoning" && saved.judgment.thinkingLevel === "high");

		saveSubagentEffort("judgment", "off", path);
		saveSubagentModel("judgment", "test", "replacement", path);
		check("model replacement preserves effort", loadSubagentModels(path).judgment?.thinkingLevel === "off");
		saveSubagentEffort("judgment", undefined, path);
		const replacement = loadSubagentModels(path).judgment;
		check("clearing effort preserves the model", replacement?.model === "replacement" && replacement.thinkingLevel === undefined);

		writeFileSync(path, JSON.stringify({ ...loadSubagentModels(path), judgment: { provider: "test", model: "reasoning", thinkingLevel: "invalid" } }));
		const ref = loadSubagentModels(path).judgment;
		check("invalid effort preserves a valid model", ref?.model === "reasoning" && ref.thinkingLevel === undefined);
		clearSubagentModel("judgment", path);
		const cleared = loadSubagentModels(path);
		check("clear removes only the judgment slot", cleared.judgment === undefined && cleared.execution?.model === "small");

		writeFileSync(path, JSON.stringify({ execution: { provider: 1 }, judgment: { model: "missing-provider" }, vibeModel: "legacy" }));
		const invalid = loadSubagentModels(path);
		check("invalid slots and the legacy global Vibe alias are ignored", invalid.execution === undefined && invalid.judgment === undefined && !("vibeModel" in invalid));
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}

	check("formatModelRef joins provider and model", formatModelRef({ provider: "test", model: "tiny" }) === "test/tiny");

	const vibePolicy = describeSubagentModelPolicy({
		execution: { provider: "vibe", model: "small", thinkingLevel: "low" },
		judgment: { provider: "vibe", model: "large", thinkingLevel: "high" },
	});
	check("both policy surfaces show each Vibe slot's alias and effort",
		[vibePolicy.text, vibePolicy.guidelines.join("\n")].every((text) =>
			text.includes("execution -> vibe/small (thinkingLevel: low)") &&
			text.includes("judgment -> vibe/large (thinkingLevel: high)") && text.includes("explicit user request")));


	const pickDir = mkdtempSync(join(tmpdir(), "subagent-models-pick-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = pickDir;
	try {
		const first = pickerCtx("test/tiny");
		const picked = await pickSubagentModel(first.ctx, "execution");
		check("pickSubagentModel persists the chosen slot", picked?.id === "tiny" && loadSubagentModels().execution?.model === "tiny");
		check("pickSubagentModel shows a slot-specific title", first.title().includes("execution"));

		const again = pickerCtx("test/small");
		await pickSubagentModel(again.ctx, "execution");
		check("re-picking includes the current value in the title", again.title().includes("current: test/tiny"));
		check("re-picking replaces the saved choice", loadSubagentModels().execution?.model === "small");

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
		check("command shows an unset judgment slot", picker.notifications.at(-1)?.message.includes("Judgment subagent model: not set (session model)") === true);
		await command.handler("judgment effort medium", picker.ctx);
		check("effort requires a model", picker.notifications.at(-1)?.level === "error" && loadSubagentModels().judgment === undefined);
		await command.handler("judgment", picker.ctx);
		check("command picker saves the judgment slot", loadSubagentModels().judgment?.model === "tiny" && picker.title().includes("judgment"));
		check("command refreshes tool guidance after selection", tools.get("subagent")?.description.includes("judgment -> test/tiny") && tools.get("subagent")?.promptGuidelines.some((line: string) => line.includes("judgment -> test/tiny")));
		await command.handler("", picker.ctx);
		check("command displays the selected judgment model", picker.notifications.at(-1)?.message.includes("Judgment subagent model: test/tiny") === true);

		const reloadedTools = new Map<string, any>();
		subagents({ ...pi, registerTool(tool: any) { reloadedTools.set(tool.name, tool); } } as ExtensionAPI);
		check("reloading retains the judgment preference in tool guidance", reloadedTools.get("subagent")?.description.includes("judgment -> test/tiny"));

		await command.handler("judgment effort medium", picker.ctx);
		check("effort command persists and refreshes both policy surfaces", loadSubagentModels().judgment?.thinkingLevel === "medium" && tools.get("subagent")?.description.includes("test/tiny (thinkingLevel: medium)") && tools.get("subagent")?.promptGuidelines.some((line: string) => line.includes("test/tiny (thinkingLevel: medium)")));
		await command.handler("", picker.ctx);
		check("summary displays effort", picker.notifications.at(-1)?.message.includes("test/tiny (thinkingLevel: medium)") === true);
		for (const args of ["basic", "basic clear", "basic effort high", "judgment effort", "judgment effort invalid", "judgment effort high extra", "judgment clear extra"]) {
			await command.handler(args, picker.ctx);
			check(`rejects malformed command: ${args}`, picker.notifications.at(-1)?.level === "error" && loadSubagentModels().judgment?.thinkingLevel === "medium");
		}
		await command.handler("judgment effort clear", picker.ctx);
		check("effort clear keeps model and refreshes guidance", loadSubagentModels().judgment?.model === "tiny" && loadSubagentModels().judgment?.thinkingLevel === undefined && !tools.get("subagent")?.description.includes("thinkingLevel: medium"));
		await command.handler("judgment effort high", picker.ctx);
		await command.handler("judgment clear", picker.ctx);
		check("command clearing judgment keeps other slots", loadSubagentModels().judgment === undefined && loadSubagentModels().execution?.model === "small");
		check("clearing restores the session-model guidance", tools.get("subagent")?.description.includes("judgment -> the session model"));

		check("the picker lists no Vibe entries without discovered aliases", first.options().every((id) => !id.startsWith("vibe/")));
		saveSubagentEffort("execution", "high");
		const vibePicker = pickerCtx("vibe/vibe-large");
		const pickedVibe = await pickSubagentModel(vibePicker.ctx, "execution", { aliases: ["vibe-small", "vibe-large"] });
		check("the picker offers all discovered aliases alongside Pi models", ["test/tiny", "vibe/vibe-small", "vibe/vibe-large"].every((id) => vibePicker.options().includes(id)));
		const savedVibe = loadSubagentModels();
		check("selecting a Vibe alias saves it in the slot and preserves effort", pickedVibe?.provider === "vibe" && pickedVibe.id === "vibe-large" &&
			savedVibe.execution?.provider === "vibe" && savedVibe.execution.model === "vibe-large" && savedVibe.execution.thinkingLevel === "high");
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
