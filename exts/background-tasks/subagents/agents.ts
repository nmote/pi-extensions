import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { SubagentModelsConfig, SubagentModelSlot } from "./model-config.ts";

export interface SubagentTaskInput {
	task: string;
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
	cwd: string;
	sessionCwd?: string;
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

export const VIBE_APPROVAL_SENTENCE = "If a tool call is rejected and no safer alternative exists, escalate it with request_human_review, explaining in the justification why the call is needed. If that escalation call itself times out, end your turn without retrying; after continuation, retry the exact call to be asked again.";
const SUPERVISION_INTRO = "You are a subagent supervised by a parent coding agent. Complete only the delegated task and report a concise, concrete result.";
const SUPERVISION_OUTRO = "You cannot spawn subagents. Follow all global and repository instructions loaded by Pi.";
export function supervisionPrompt(backend: ResolvedSubagentTask["backend"]): string {
	const backendInstructions = backend === "vibe"
		? `Do not call ask_user_question; report the question in your final response. ${VIBE_APPROVAL_SENTENCE}`
		: process.env.BAKERY_ID ? "Assist the Bakery worker only. Backlog access is read-only. Try safer alternatives to denied actions, then report blockers."
		: "Never ask the parent to approve a tool call: attempt the call and let the policy extensions route any approval request directly to the user.";
	return `${SUPERVISION_INTRO}

Work autonomously when the answer follows from the task or repository. If you are blocked by missing context, a consequential choice, or coordination, end your turn with **Blocked:** followed by a concrete question for the parent and enough context to answer it. ${backendInstructions}

${SUPERVISION_OUTRO}`;
}

type SavedTask = Omit<ResolvedSubagentTask, "slot"> & { slot?: SubagentModelSlot | "routine" | "complex" };

export function upgradeSubagentTask(task: SavedTask): ResolvedSubagentTask {
	const [intro, instructions, outro, ...body] = task.systemPrompt.split("\n\n");
	const legacyPrompt = intro === SUPERVISION_INTRO && outro === SUPERVISION_OUTRO && instructions.includes("Use ask_supervisor");
	const { slot, ...rest } = task;
	const tools = task.tools;
	return {
		...rest,
		...(slot && { slot: slot === "routine" ? "execution" : slot === "complex" ? "judgment" : slot }),
		...(legacyPrompt ? { systemPrompt: [supervisionPrompt(task.backend), ...body].join("\n\n") } : {}),
		...(tools?.includes("ask_supervisor") ? { tools: tools.filter((tool) => tool !== "ask_supervisor") } : {}),
	};
}

export function resolveVibeThinkingLevel(
	task: Pick<ResolvedSubagentTask, "slot" | "vibeThinkingOverride">,
	config: SubagentModelsConfig | undefined,
): ThinkingLevel | undefined {
	const ref = task.slot ? config?.[task.slot] : undefined;
	return task.vibeThinkingOverride ?? (ref?.provider === "vibe" ? ref.thinkingLevel : undefined);
}

export function resolveSubagentTask(
	input: SubagentTaskInput,
	defaults: DispatchDefaults,
	config?: SubagentModelsConfig,
): ResolvedSubagentTask {
	const task = input.task.trim();
	if (!task) throw new Error("Subagent task cannot be empty");

	const { slot } = input;
	if ((slot === undefined) === (input.model === undefined)) {
		throw new Error('Provide exactly one of slot or model per task; use model: "inherit" for the session model');
	}
	const ref = slot ? config?.[slot] : undefined;
	if (slot && !ref) throw new Error(`No model configured for slot ${slot}`);
	const selected = ref ? `${ref.provider}/${ref.model}` : input.model?.trim();
	if (!selected) throw new Error("Subagent model cannot be empty");
	const model = selected === "inherit" ? defaults.model : selected;
	if (!model) throw new Error("No session model to inherit");
	const vibeModel = model?.startsWith("vibe/") ? model.slice("vibe/".length) : undefined;
	const backend = vibeModel !== undefined ? "vibe" : "pi";
	if (vibeModel !== undefined && !vibeModel.trim()) throw new Error('Vibe needs a model alias: use "vibe/<alias>"');

	return {
		task,
		cwd: input.cwd ?? defaults.cwd,
		backend, slot, model,
		autoApproveMode: defaults.autoApproveMode,
		systemPrompt: supervisionPrompt(backend),
		...(backend === "vibe" ? {
			vibeModel,
			thinkingLevel: resolveVibeThinkingLevel({ slot, vibeThinkingOverride: input.thinkingLevel }, config),
			vibeThinkingOverride: input.thinkingLevel,
		} : {
			thinkingLevel: input.thinkingLevel ?? ref?.thinkingLevel ?? defaults.thinkingLevel,
		}),
	};
}
