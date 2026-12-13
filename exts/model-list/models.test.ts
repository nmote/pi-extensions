import { createEventBus, type ExtensionAPI, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { VIBE_MODELS_CHANNEL } from "../shared/vibe-models.ts";
import modelList from "./index.ts";
import { matchingModelIds, type AvailableModel } from "./models.ts";

let failures = 0;
function check(name: string, condition: boolean): void {
	if (condition) console.log(`  ok  ${name}`);
	else {
		failures++;
		console.error(`FAIL  ${name}`);
	}
}

const models: AvailableModel[] = [
	{ provider: "openai-codex", id: "zeta", name: "Zeta" },
	{ provider: "anthropic", id: "alpha", name: "Quick Claude" },
];

check(
	"lists sorted provider/model identifiers",
	matchingModelIds(models).join(",") === "anthropic/alpha,openai-codex/zeta",
);
check(
	"filters case-insensitively by model name",
	matchingModelIds(models, " QUICK ").join(",") === "anthropic/alpha",
);
check("filters by provider", matchingModelIds(models, "codex").join(",") === "openai-codex/zeta");
check("reports no matches", matchingModelIds(models, "missing").length === 0);

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
let tool: Tool;
const events = createEventBus();
modelList({ events, on() {}, registerTool(value: Tool) { tool = value; } } as unknown as ExtensionAPI);
const ctx = { modelRegistry: { getAvailable: () => models } } as unknown as ExtensionToolContext;
const list = async () => (await tool.execute("list", { query: "VIBE/" }, undefined, undefined, ctx)).content[0];
const before = await list();
events.emit(VIBE_MODELS_CHANNEL, ["small", "large"]);
const after = await list();
check("list_models reads the current session catalog without waiting for discovery",
	before?.type === "text" && before.text.startsWith("No available models") &&
	after?.type === "text" && after.text.endsWith("vibe/large\nvibe/small"));

if (failures > 0) {
	console.error(`\n${failures} check(s) failed`);
	process.exit(1);
}
console.log("\nall checks passed");
