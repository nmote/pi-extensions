/**
 * Preferred subagent models for routine and complex tasks.
 *
 * The choice lives at ~/.pi/agent/extensions/subagent-models.json and is
 * managed by /subagent-models and /vibe-subagent-model. Pi slot preferences
 * are advisory; Vibe runs use the saved Vibe alias.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { pickModel } from "../shared/small-model.ts";
import type { NamedModel } from "../shared/small-model-picker.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ThinkingLevel[];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return THINKING_LEVELS.some((level) => level === value);
}

export type SubagentModelSlot = "routine" | "complex";

export interface SubagentModelRef {
	provider: string;
	model: string;
	thinkingLevel?: ThinkingLevel;
}

export interface SubagentModelsConfig {
	routine?: SubagentModelRef;
	complex?: SubagentModelRef;
	vibeModel?: string;
}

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
		routine: parseRef(raw.routine),
		complex: parseRef(raw.complex),
		...(typeof raw.vibeModel === "string" && raw.vibeModel.trim() ? { vibeModel: raw.vibeModel } : {}),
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

export function saveVibeModel(alias: string, path = configPath()): void {
	writeConfig(path, { ...readConfig(path), vibeModel: alias });
}

export function clearVibeModel(path = configPath()): void {
	const config = readConfig(path) ?? {};
	delete config.vibeModel;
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
	const vibeAlias = config.vibeModel ? `\`${config.vibeModel}\`` : "unset — run /vibe-subagent-model";
	const vibeSetting = config.vibeModel || config.routine?.provider === "vibe" || config.complex?.provider === "vibe"
		? `Vibe model: ${vibeAlias}. Vibe runs never take a per-call model.`
		: undefined;
	const formatSlot = (ref: SubagentModelRef | undefined, fallback: string) => {
		if (!ref) return fallback;
		if (ref.provider !== "vibe") return formatModelRef(ref);
		return `vibe backend (model from /vibe-subagent-model = ${vibeAlias}, effort ${ref.thinkingLevel ?? "default"}) — call subagent with backend:'vibe', never model`;
	};
	const routine = formatSlot(config.routine, "the session model");
	const complex = formatSlot(config.complex, "the session model (omit model)");
	return {
		text:
			`Preferred subagent models (advisory, not binding): routine tasks -> ${routine}; complex tasks -> ${complex}. ` +
			"Pass the recommended thinkingLevel explicitly when it fits. An explicit user request for a model or thinking level always overrides these." +
			(vibeSetting ? `\n${vibeSetting}` : ""),
		guidelines: [
			`Prefer the user's subagent model preferences when they fit: routine tasks -> ${routine}, complex tasks -> ${complex}. ` +
				"These are advisory; pass the recommended thinkingLevel explicitly when it fits, and honor an explicit user request for a model or thinking level first.",
			...(vibeSetting ? [vibeSetting] : []),
		],
	};
}

/** Show the shared picker for one slot and persist the choice. Returns the chosen model. */
export async function pickSubagentModel(
	ctx: ExtensionContext,
	slot: SubagentModelSlot,
	options: { signal?: AbortSignal } = {},
): Promise<NamedModel | undefined> {
	const config = loadSubagentModels();
	const current = config[slot];
	const currentRef = current ? formatModelRef(current) : undefined;
	const title = currentRef
		? `Pick the model for ${slot} subagent tasks (current: ${currentRef}):`
		: `Pick the model for ${slot} subagent tasks:`;
	const picked = await pickModel(ctx, {
		signal: options.signal,
		title,
		emptyMessage: "subagent-models: no authenticated models available",
		saveErrorPrefix: "subagent-models: could not save model selection",
		extraCandidates: [{
			provider: "vibe",
			id: config.vibeModel ?? "",
			name: "Mistral Vibe (vibe-acp backend — model from /vibe-subagent-model)",
		}],
		save: (provider, model) => {
			if (provider !== "vibe" || config.vibeModel) saveSubagentModel(slot, provider, model);
		},
	});
	if (picked?.provider === "vibe" && !config.vibeModel) {
		ctx.ui.notify("Set the vibe model first with /vibe-subagent-model", "error");
		return undefined;
	}
	return picked;
}
