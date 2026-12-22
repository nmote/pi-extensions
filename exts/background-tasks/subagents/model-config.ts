/**
 * Preferred subagent models for execution and judgment.
 *
 * The choice lives at ~/.pi/agent/extensions/subagent-models.json and is
 * managed by /subagent-models.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { vibeModel } from "../../shared/vibe-models.ts";
import { pickModel } from "../../shared/small-model.ts";
import type { NamedModel } from "../../shared/small-model-picker.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ThinkingLevel[];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return THINKING_LEVELS.some((level) => level === value);
}

export type SubagentModelSlot = "execution" | "judgment";

export const SLOT_GUIDANCE = "Choose by the decision required, not task size. Use execution for well-specified work you can independently verify (including large refactors or factual investigation). Use judgment to uncover risks, weigh tradeoffs, or decide under uncertainty (even for a small change).";

export interface SubagentModelRef {
	provider: string;
	model: string;
	thinkingLevel?: ThinkingLevel;
}

export type SubagentModelsConfig = Partial<Record<SubagentModelSlot, SubagentModelRef>>;

export function configPath(): string {
	return join(getAgentDir(), "extensions", "subagent-models.json");
}

function parseRef(raw: unknown): SubagentModelRef | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const value = raw as Record<string, unknown>;
	return typeof value.provider === "string" && typeof value.model === "string"
		? {
			provider: value.provider,
			model: value.model,
			...(isThinkingLevel(value.thinkingLevel) ? { thinkingLevel: value.thinkingLevel } : {}),
		}
		: undefined;
}

function readConfig(path: string): Record<string, unknown> | undefined {
	if (!existsSync(path)) return undefined;

	try {
		const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("expected a config object");
		return raw as Record<string, unknown>;
	} catch (error) {
		console.error(`subagent-models: could not parse ${path}: ${error}`);
		return undefined;
	}
}

export function loadSubagentModels(path = configPath()): SubagentModelsConfig {
	const raw = readConfig(path);
	if (!raw) return {};
	return {
		execution: parseRef(raw.execution ?? raw.routine),
		judgment: parseRef(raw.judgment ?? raw.complex),
	};
}

function writeConfig(path: string, config: object): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}

export function saveSubagentModel(
	slot: SubagentModelSlot,
	provider: string,
	model: string,
	path = configPath(),
): void {
	const config = loadSubagentModels(path);
	config[slot] = { ...config[slot], provider, model };
	writeConfig(path, config);
}

export function saveSubagentEffort(
	slot: SubagentModelSlot,
	thinkingLevel: ThinkingLevel | undefined,
	path = configPath(),
): void {
	const config = loadSubagentModels(path);
	const ref = config[slot];
	if (!ref) throw new Error(`Set a model for ${slot} before setting effort`);
	if (thinkingLevel === undefined) delete ref.thinkingLevel;
	else ref.thinkingLevel = thinkingLevel;
	writeConfig(path, config);
}

export function clearSubagentModel(slot: SubagentModelSlot, path = configPath()): void {
	const config = loadSubagentModels(path);
	delete config[slot];
	writeConfig(path, config);
}

export function formatModelRef(ref: SubagentModelRef): string {
	return `${ref.provider}/${ref.model}${ref.thinkingLevel ? ` (thinkingLevel: ${ref.thinkingLevel})` : ""}`;
}

export interface SubagentModelPolicy {
	/** Compact guidance appended to the subagent tool description. */
	text: string;
	/** Guideline bullets appended to the subagent tool promptGuidelines. */
	guidelines: string[];
}

/** Build advisory model guidance from the saved preferences. */
export function describeSubagentModelPolicy(config: SubagentModelsConfig): SubagentModelPolicy {
	const execution = config.execution ? formatModelRef(config.execution) : "not set";
	const judgment = config.judgment ? formatModelRef(config.judgment) : "not set";
	const text = `Each task requires exactly one of slot or model. Use model: "inherit" for the session model. Slots select saved model and effort: execution -> ${execution}; judgment -> ${judgment}. Honor an explicit user request for a model or thinking level first.`;
	return { text, guidelines: [text, SLOT_GUIDANCE] };
}

/** Show the shared picker for one slot and persist the choice. Returns the chosen model. */
export async function pickSubagentModel(
	ctx: ExtensionContext,
	slot: SubagentModelSlot,
	options: { signal?: AbortSignal; aliases?: readonly string[] } = {},
): Promise<NamedModel | undefined> {
	const config = loadSubagentModels();
	const current = config[slot];
	const currentRef = current ? formatModelRef(current) : undefined;
	const title = currentRef
		? `Pick the model for ${slot} subagent tasks (current: ${currentRef}):`
		: `Pick the model for ${slot} subagent tasks:`;
	return pickModel(ctx, {
		signal: options.signal,
		title,
		emptyMessage: "subagent-models: no authenticated models available",
		saveErrorPrefix: "subagent-models: could not save model selection",
		extraCandidates: options.aliases?.map(vibeModel),
		save: (provider, model) => saveSubagentModel(slot, provider, model),
	});
}
