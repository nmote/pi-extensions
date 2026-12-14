import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadModelSelection, pickModel, saveModelSelection } from "../shared/small-model.ts";
import { summarize, summaryContext } from "./summary.ts";

export default function compactionModel(pi: ExtensionAPI): void {
	const path = join(getAgentDir(), "extensions", "compaction-model.json");

	pi.on("session_start", (_event, ctx) => {
		const { provider, model } = loadModelSelection(path);
		if (ctx.hasUI && (!provider || !model)) {
			ctx.ui.notify("No compaction model selected. Using the active model. Choose one with /compaction-model.", "warning");
		}
	});

	pi.registerCommand("compaction-model", {
		description: "Pick a model for session compaction",
		handler: async (_args, ctx) => {
			const { provider, model } = loadModelSelection(path);
			const current = provider && model ? `${provider}/${model}` : "not selected";
			await pickModel(ctx, {
				title: `Pick the compaction model (current: ${current}):`,
				emptyMessage: "compaction-model: no authenticated models available",
				saveErrorPrefix: "compaction-model: could not save model selection",
				save: (provider, id) => {
					saveModelSelection(path, provider, id);
					ctx.ui.notify(`compaction-model: set to ${provider}/${id}`, "info");
				},
			});
		},
	});

	pi.on("session_before_compact", async ({ preparation, customInstructions, signal }, ctx) => {
		const { provider, model } = loadModelSelection(path);
		const active = ctx.model;
		const context = summaryContext(preparation, customInstructions);
		const { firstKeptEntryId, tokensBefore } = preparation;
		async function run(candidate: NonNullable<typeof active>) {
			const details = { provider: candidate.provider, model: candidate.id };
			const result = await summarize(ctx.modelRegistry, candidate, context, signal, usage => {
				pi.appendUsage({ kind: "compaction", ...details, usage, note: "Discarded summary" });
			});
			return { compaction: { ...result, firstKeptEntryId, tokensBefore, details } };
		}
		if (provider && model && (provider !== active?.provider || model !== active?.id)) {
			try {
				const chosen = ctx.modelRegistry.find(provider, model);
				if (!chosen) throw new Error("Model unavailable");
				return await run(chosen);
			} catch (error) {
				if (signal.aborted) return { cancel: true };
				ctx.ui.notify(`Compaction with ${provider}/${model} failed (${error}). Using the active model.`, "warning");
			}
		}
		if (!active) return;
		try {
			return await run(active);
		} catch (error) {
			if (signal.aborted) return { cancel: true };
			ctx.ui.notify(`Compaction failed (${error}). Using Pi's default compaction.`, "warning");
		}
	});
}
