import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { discoverConfiguredAgents } from "../agent-config/config.ts";
import type { NamedAgentDefinition } from "../agent-config/agents.ts";
import type { SubagentModelsConfig, SubagentModelSlot } from "./model-config.ts";

export interface SubagentTaskInput {
	task: string;
	agent?: string;
	backend?: "pi" | "vibe";
	slot?: SubagentModelSlot;
	cwd?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

export interface DispatchDefaults {
	cwd: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	autoApproveMode?: string;
}

export interface ResolvedSubagentTask {
	task: string;
	agent: string;
	cwd: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	autoApproveMode?: string;
	systemPrompt: string;
	tools?: string[];
	backend?: "pi" | "vibe";
	slot?: SubagentModelSlot;
	vibeModel?: string;
	vibeThinkingOverride?: ThinkingLevel;
}

export interface NamedAgentDiscovery {
	directory: string | undefined;
	agents: NamedAgentDefinition[];
	errors: string[];
}

export const VIBE_APPROVAL_SENTENCE = "If a tool call is rejected and no safer alternative exists, escalate it with request_human_review, explaining in the justification why the call is needed. If that escalation call itself times out, end your turn without retrying; after continuation, retry the exact call to be asked again.";
const SUPERVISION_INTRO = "You are a subagent supervised by a parent coding agent. Complete only the delegated task and report a concise, concrete result.";
const SUPERVISION_OUTRO = "You cannot spawn subagents. Follow all global and repository instructions loaded by Pi.";
function supervisionPrompt(backend: ResolvedSubagentTask["backend"]): string {
	const backendInstructions = backend === "vibe"
		? `Do not call ask_user_question; report the question in your final response. ${VIBE_APPROVAL_SENTENCE}`
		: "Never ask the parent to approve a tool call: attempt the call and let the policy extensions route any approval request directly to the user.";
	return `${SUPERVISION_INTRO}

Work autonomously when the answer follows from the task or repository. If you are blocked by missing context, a consequential choice, or coordination, end your turn with **Blocked:** followed by a concrete question for the parent and enough context to answer it. ${backendInstructions}

${SUPERVISION_OUTRO}`;
}

export function upgradeSubagentTask(task: ResolvedSubagentTask): ResolvedSubagentTask {
	const [intro, instructions, outro, ...body] = task.systemPrompt.split("\n\n");
	const legacyPrompt = intro === SUPERVISION_INTRO && outro === SUPERVISION_OUTRO && instructions.includes("Use ask_supervisor");
	const tools = task.tools;
	return {
		...task,
		...(legacyPrompt ? { systemPrompt: [supervisionPrompt(task.backend), ...body].join("\n\n") } : {}),
		...(tools?.includes("ask_supervisor") ? { tools: tools.filter((tool) => tool !== "ask_supervisor") } : {}),
	};
}

/** Built-in named agent pinning the vibe-acp backend without a slot. */
export const BUILTIN_VIBE_AGENT: NamedAgentDefinition = {
	name: "vibe",
	description: "Mistral Vibe via vibe-acp (ACP backend); model comes from /vibe-subagent-model, never per-call",
	systemPrompt: "",
	backend: "vibe",
	filePath: "(built-in)",
};

export function discoverNamedAgents(): NamedAgentDiscovery {
	const discovery = discoverConfiguredAgents();
	const agents = [...discovery.definitions];
	if (!agents.some(({ name }) => name === "vibe")) agents.push(BUILTIN_VIBE_AGENT);
	return { directory: discovery.directory, agents, errors: discovery.errors };
}

export function formatNamedAgentCatalog(discovery: NamedAgentDiscovery): string {
	const entries = [...discovery.agents]
		.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
		.map((agent) => `${agent.name}: ${agent.description}`)
		.join("\n\n") || "none";
	const errors = discovery.errors.length
		? `\n\nDiscovery errors:\n${[...discovery.errors].sort().join("\n")}`
		: "";
	return `Agent directory: ${discovery.directory ?? "invalid configuration"}\n\nNamed subagents:\n${entries}${errors}`;
}

export function resolveVibePreferences(
	config: SubagentModelsConfig | undefined, slot: SubagentModelSlot | undefined, override: ThinkingLevel | undefined,
) {
	const vibeModel = config?.vibeModel;
	if (!vibeModel) throw new Error("vibe backend needs a model alias: run /vibe-subagent-model");
	if (!override && !slot) {
		const vibeSlots = (["routine", "complex"] as const).filter((candidate) => config[candidate]?.provider === "vibe");
		if (vibeSlots.length > 1) throw new Error("pass slot or thinkingLevel: both routine and complex slots are vibe refs");
		slot = vibeSlots[0];
	}
	const ref = slot ? config[slot] : undefined;
	return {
		vibeModel, model: `vibe/${vibeModel}`,
		thinkingLevel: override ?? (ref?.provider === "vibe" ? ref.thinkingLevel : undefined),
	};
}

export function resolveSubagentTask(
	input: SubagentTaskInput,
	defaults: DispatchDefaults,
	namedAgents: NamedAgentDefinition[],
	config?: SubagentModelsConfig,
): ResolvedSubagentTask {
	const task = input.task.trim();
	if (!task) throw new Error("Subagent task cannot be empty");

	let definition: NamedAgentDefinition | undefined;
	if (input.agent) {
		definition = namedAgents.find((candidate) => candidate.name === input.agent);
		if (!definition) {
			const available = namedAgents.map((candidate) => candidate.name).join(", ") || "none";
			throw new Error(`Unknown subagent "${input.agent}". Named agents: ${available}`);
		}
	}

	const backend = input.backend ?? definition?.backend ?? "pi";
	if (backend === "vibe" && input.model !== undefined) {
		throw new Error('backend:"vibe" never takes a per-call model; set it with /vibe-subagent-model');
	}
	if (backend === "vibe" && definition?.tools !== undefined) {
		throw new Error(`named agent "${definition.name}" restricts its tools; the vibe backend cannot enforce a tool list — dispatch it with backend "pi"`);
	}
	const slot = input.slot;
	const ref = slot ? config?.[slot] : undefined;
	const piRef = input.model === undefined && ref?.provider !== "vibe" ? ref : undefined;
	const configuredModel = piRef ? `${piRef.provider}/${piRef.model}` : input.model ?? definition?.model;
	const model = !configuredModel || configuredModel === "inherit" ? defaults.model : configuredModel;
	const supervision = supervisionPrompt(backend);
	const systemPrompt = definition?.systemPrompt.trim()
		? `${supervision}\n\n${definition.systemPrompt.trim()}`
		: supervision;

	return {
		task,
		agent: definition?.name ?? "general",
		cwd: input.cwd ?? defaults.cwd,
		backend, slot,
		autoApproveMode: defaults.autoApproveMode,
		systemPrompt,
		...(backend === "vibe" ? {
			...resolveVibePreferences(config, slot, input.thinkingLevel),
			vibeThinkingOverride: input.thinkingLevel,
		} : {
			model,
			thinkingLevel: input.thinkingLevel ?? piRef?.thinkingLevel ?? defaults.thinkingLevel,
			tools: definition?.tools,
		}),
	};
}
