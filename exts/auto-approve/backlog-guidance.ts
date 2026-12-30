import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { workerId } from "../backlog/task.ts";
import { associatedItem } from "../backlog/association.ts";
import { backlogItems, itemChoices } from "../backlog/completions.ts";
import { guidanceSources, loadGuidance, saveGuidance, type GuidanceSource } from "../backlog/guidance.ts";
import { backlogDir, BacklogStore, isItemId } from "../backlog/store.ts";
import { cancellableEditor, type ApprovalGuidance } from "../shared/approval-guidance.ts";
import { complete } from "../shared/completions.ts";
import { publicationInstruction } from "./worker.ts";
import type { ApprovalQueue } from "./approval-queue.ts";
import { pickGuidancePreset } from "./guidance-preset-picker.ts";
import { loadGuidancePreset } from "./guidance-presets.ts";

/** Keep item policy out of editable session text, presets and sandbox grants. */
export async function effectiveGuidance(ctx: ExtensionContext, session: () => ApprovalGuidance): Promise<ApprovalGuidance> {
	const id = workerId() ?? associatedItem(ctx.sessionManager);
	if (!id) return session();
	const sources = await loadGuidance(new BacklogStore(backlogDir()), id);
	if (id !== (workerId() ?? associatedItem(ctx.sessionManager))) throw new Error("Backlog association changed; retry");
	return combine(sources, session());
}

/** Only the worker's own evaluator sees delivery authority, never the guidance RPC. */
export async function workerEvaluation(ctx: ExtensionContext, id: string, session: () => ApprovalGuidance) {
	const snapshot = await new BacklogStore(backlogDir()).load();
	const policy = combine(guidanceSources(snapshot, id), session());
	return { policy, instruction: publicationInstruction(ctx, snapshot, id) };
}

function combine(sources: GuidanceSource[], current: ApprovalGuidance): ApprovalGuidance {
	const parts = sources.map(source => source.text).filter(Boolean);
	if (!parts.length) return current;
	if (current.text) parts.push(current.text);
	const list = parts.map((text, i) => `${i + 1}. ${text}`).join("\n\n");
	return { text: `In case of conflict, later guidance takes precedence.\n${list}`, revision: current.revision };
}

function preview(sources: GuidanceSource[], session: string): string {
	const local = sources.at(-1)!;
	const inherited = sources.slice(0, -1).filter(s => s.text).map(s => `#${s.id}: ${s.text}`);
	return [
		`Evaluator guidance for #${local.id} and its descendants (general to specific)`,
		"Unsandboxed shells can modify backlog files. Keep the store protected.",
		`Inherited: ${inherited.join("\n") || "(none)"}`,
		`Local: ${local.text || "(none)"}`,
		...(session ? [`Session only: ${session}`] : []),
	].join("\n\n");
}

export function registerBacklogGuidance(pi: ExtensionAPI, queue: ApprovalQueue, session: () => ApprovalGuidance) {
	const store = new BacklogStore(backlogDir());
	pi.registerCommand("backlog-guidance", {
		description: "Review inherited evaluator guidance and edit local guidance for a backlog ID",
		async getArgumentCompletions(prefix) { return complete(prefix, itemChoices(await backlogItems(store))); },
		async handler(args, ctx) {
			if (!ctx.hasUI) return;
			const id = args.trim();
			if (!isItemId(id)) return ctx.ui.notify("Usage: /backlog-guidance ID", "error");
			await queue.select(async signal => {
				try {
					const sources = await loadGuidance(store, id);
					signal.throwIfAborted();
					const local = sources.at(-1)!;
					const sessionText = associatedItem(ctx.sessionManager) === id ? session().text : "";
					const options = ["Edit local guidance", "Load preset"];
					const choice = await ctx.ui.select(preview(sources, sessionText), options, { signal });
					let initial = local.text;
					if (choice === options[1]) {
						const name = await pickGuidancePreset(ctx, signal);
						if (!name) return;
						initial = loadGuidancePreset(name).text;
					} else if (choice !== options[0]) return;
					const text = await cancellableEditor(ctx, `Local guidance for #${id} and descendants (empty clears; no sandbox grants)`, initial, signal);
					if (text === undefined || text === local.text || signal.aborted) return;
					await saveGuidance(store, sources, text.trim() ? text : "", signal);
					ctx.ui.notify(`Saved evaluator guidance for #${id}.`, "info");
				} catch (error) {
					if (!signal.aborted) ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
				return undefined;
			}, ctx.signal);
		},
	});
}
