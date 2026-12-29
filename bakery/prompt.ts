import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { BacklogItem, StoreSnapshot } from "../exts/backlog/store.ts";
import { pending } from "../exts/backlog/threads.ts";
import type { deliveryMode, Dispatch } from "./model.ts";

export function windDown(mode: Dispatch["mode"]) {
	const pause = "Bakery pause requested. Stop at the nearest sensible point.";
	if (mode === "answer") return `${pause} Leave remaining questions pending. Summarize progress in your response and end the turn.`;
	return `${pause} Start no new work. Validate and commit coherent work on this branch when practical; preserve unfinished changes. Append progress, partial work, pending checks and next steps to your backlog item. End the turn without integration, landing, checkpoint, finish or suspend.`;
}

export function envelope(id: string, text: string) {
	return `Bakery #${id}:\n${text}`;
}

function assignmentPrefix(id: string) {
	return `Bakery assignment ${id} `;
}

// A session can contain only a supervisor dispatch or an interrupted startup.
export function hasAssignment(id: string, branch: SessionEntry[]) {
	const prefix = envelope(id, assignmentPrefix(id));
	return branch.some(entry => {
		if (entry.type !== "message" || entry.message.role !== "user") return false;
		const { content } = entry.message;
		const text = typeof content === "string" ? content : content.find(part => part.type === "text")?.text;
		return text?.startsWith(prefix);
	});
}

export function assignment(item: BacklogItem, snapshot: StoreSnapshot, mode: Dispatch["mode"], updates: string, delivery: ReturnType<typeof deliveryMode>, resume?: string) {
	if (mode === "answer") {
		const requests = pending(snapshot).filter(q => q.recipient === item.id);
		return `Bakery supervisor dispatch for ${item.id}. Only answer or escalate these questions, then stop. Do not work on implementation or change your previous wait.\n${JSON.stringify(requests)}`;
	}
	const recovery = `${item.bakery?.landing ? ` Recover interrupted ${item.bakery.landing.checkpoint ? "checkpoint" : "finish"} of ${item.bakery.landing.commit} before continuing.` : ""}${item.bakery?.rebaseHandoffs ? ` Revalidate and confirm retained child IDs in integrated: ${item.bakery.rebaseHandoffs.join(" ")}.` : ""}`;
	const unanswered = item.bakery?.threads?.filter(thread => thread.messages.at(-1)?.action !== "answer");
	if (updates && unanswered?.length) {
		updates = `Still awaiting decisions; child updates do not grant permission: ${unanswered.map(t => t.id).join(", ")}\n${updates}`;
	}
	if (resume) return `Resume task execution for ${item.id}.${updates ? "" : ` ${resume}`}${recovery}\n${updates}`.trimEnd();
	let depth = 1;
	for (let parent = item.parent; parent && depth <= 5; parent = snapshot.items.get(parent)?.item.parent) depth++;
	return `${assignmentPrefix(item.id)}(depth ${depth} of 5). Consult the backlog for dependencies, child deliveries, answers and other context as needed. Reconcile existing files, Git history, pause notes and any interrupted actions before continuing. A Bakery pause overrides instructions to continue or deliver; follow the wind-down request and end the turn. Stay within the objective, repository rules and permissions. Preserve human decisions and acceptance criteria as you maintain the description. Do not publish or land changes yourself.${delivery === "local" ? " Checkpoint and finish rebase and land locally. If a task rebase is interrupted, inspect git status, resolve clear conflicts and continue the rebase in this worktree. Ask if intent is unclear. Revalidate after rebasing before retrying the same tool. Do not modify the primary checkout." : ""}

Execute straightforward work yourself. Use Pi subagents readily for bounded investigation, independent judgment, review and isolated assistance. Create backlog children deliberately for outcomes deserving their own workspace, validation and handoff. To plan without scheduling, add a child with assignedTo: "". Delegate an open unassigned direct child in your repository with an assignedTo: "bakery" update alone. Commit prerequisites before delegating: same-repository children start from your committed task branch tip at delegation, not your working changes or later commits. Give each enough context and acceptance criteria for a fresh agent. Plan incrementally; add dependencies only for required outputs. At maximum depth work directly or ask for help. Continue independent work after delegating. Integrate child and prerequisite commits when useful. Use immutable handoff IDs, not branch tips. Check backlog read for prior integrations. Merge if ancestry is intact; after a rebase or cherry-pick, compare ranges and apply only the delta since the last integrated child commit. Never replay a checkpoint on final notification. Validate the combined result and include rewritten child IDs in integrated on checkpoint or finish.

Use ask for decisions. Denials stand; try authorized alternatives first, then ask Nat for a guidance_change if necessary. When no productive work remains and a question or direct child is pending, call suspend alone with a reason. Continue on any answer, child checkpoint, completion or drop. Commit to ${item.bakery?.branch} and validate. Use checkpoint for independently useful milestones, then continue on this branch. Only finish signals final delivery; call it with evidence even if the last checkpoint covers HEAD.${recovery} Only titles beginning with [non-code] allow findings and evidence instead of a commit. Neither an ordinary response nor a clean worktree signals completion.

${updates}`;
}
