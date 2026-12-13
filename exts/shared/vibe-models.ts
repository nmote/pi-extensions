export const VIBE_MODELS_CHANNEL = "subagents:vibe-models";

export function vibeModel(id: string) {
	return { provider: "vibe", id, name: `Mistral Vibe: ${id}` };
}
