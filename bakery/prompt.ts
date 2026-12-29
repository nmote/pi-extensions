import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { BacklogItem, StoreSnapshot } from "../exts/backlog/store.ts";
import { pending, questionText, unseenQuestion } from "../exts/backlog/threads.ts";
import { type deliveryMode, dependencyBlock } from "./model.ts";

export function windDown() {
	const pause = "Bakery pause requested. Stop at the nearest sensible point.";
	return `${pause} Start no new work. Validate and commit coherent work on this branch when practical; preserve unfinished changes. Append progress, partial work, pending checks and next steps to your backlog item. End the turn without integration, landing, checkpoint, finish or suspend.`;
}

export function envelope(id: string, text: string) {
	return `Bakery #${id}:\n${text}`;
}

function assignmentPrefix(id: string) {
	return `Bakery assignment ${id} `;
}

// Legacy sessions and interrupted startups may lack an assignment.
export function hasAssignment(id: string, branch: SessionEntry[]) {
	const prefix = envelope(id, assignmentPrefix(id));
	return branch.some(entry => {
		if (entry.type !== "message" || entry.message.role !== "user") return false;
		const { content } = entry.message;
		const text = typeof content === "string" ? content : content.find(part => part.type === "text")?.text;
		return text?.startsWith(prefix);
	});
}

export function dependencyWarning(blocker: string) {
	return `${blocker}. Do not do prerequisite-dependent work or deliver. Continue independent work only.`;
}

export function assignment(item: BacklogItem, snapshot: StoreSnapshot, updates: string, delivery: ReturnType<typeof deliveryMode>, resume?: string) {
	const incoming = pending(snapshot).filter(q => q.recipient === item.id);
	const deferred = incoming.filter(q => !unseenQuestion(item, q));
	const blocker = dependencyBlock(snapshot, item);
	updates = [blocker && dependencyWarning(blocker), ...deferred.map(questionText), updates].filter(Boolean).join("\n");
	const recovery = `${item.bakery?.landing ? ` Recover interrupted ${item.bakery.landing.checkpoint ? "checkpoint" : "finish"} of ${item.bakery.landing.commit} before continuing.` : ""}${item.bakery?.rebaseHandoffs ? ` Revalidate and confirm retained child IDs in integrated: ${item.bakery.rebaseHandoffs.join(" ")}.` : ""}`;
	const unanswered = item.bakery?.threads?.filter(thread => thread.messages.at(-1)?.action !== "answer");
	if (unanswered?.length) {
		updates = `Still awaiting decisions; child updates do not grant permission: ${unanswered.map(t => t.id).join(", ")}\n${updates}`;
	}
	const discretion = "Routed questions wake you for normal task work. Investigate, delegate, ask upward, answer or escalate as appropriate. You may suspend with questions deferred if another event can wake you. Resolve questions owed before finish.";
	if (resume && incoming.length) updates = `${discretion}\n${updates}`;
	if (resume) return `Resume task execution for ${item.id}.${updates ? "" : ` ${resume}`}${recovery}\n${updates}`.trimEnd();
	let depth = 1;
	for (let parent = item.parent; parent && depth <= 5; parent = snapshot.items.get(parent)?.item.parent) depth++;
	return `${assignmentPrefix(item.id)}(depth ${depth} of 5). Consult the backlog for dependencies, child deliveries, answers and other context as needed. Reconcile existing files, Git history, pause notes and any interrupted actions before continuing. A Bakery pause overrides instructions to continue or deliver; follow the wind-down request and end the turn. Stay within the objective, repository rules and permissions. Preserve human decisions and acceptance criteria as you maintain the description. Do not publish or land changes yourself.${delivery === "local" ? " Checkpoint and finish rebase and land locally. If a task rebase is interrupted, inspect git status, resolve clear conflicts and continue the rebase in this worktree. Ask if intent is unclear. Revalidate after rebasing before retrying the same tool. Do not modify the primary checkout." : ""}

Execute straightforward work yourself. Use Pi subagents readily for bounded investigation, independent judgment, review and isolated assistance. Create backlog children deliberately for outcomes deserving their own workspace, validation and handoff. To plan without scheduling, add a child with assignedTo: "". Delegate an open unassigned direct child in your repository with an assignedTo: "bakery" update alone. Commit prerequisites before delegating: same-repository children start from your committed task branch tip at delegation, not your working changes or later commits. Give each enough context and acceptance criteria for a fresh agent. Plan incrementally; add dependencies only for required outputs. At maximum depth work directly or ask for help. Continue independent work after delegating. Integrate child and prerequisite commits when useful. Use immutable handoff IDs, not branch tips. Check backlog read for prior integrations. Merge if ancestry is intact; after a rebase or cherry-pick, compare ranges and apply only the delta since the last integrated child commit. Never replay a checkpoint on final notification. Validate the combined result and include rewritten child IDs in integrated on checkpoint or finish.

${discretion} Use ask for decisions. Denials stand; try authorized alternatives first, then ask Nat for a guidance_change if necessary. When no productive work remains and a question, direct child or prerequisite is pending, call suspend alone with a reason. Continue on any answer, child checkpoint, completion or drop. Commit to ${item.bakery?.branch} and validate. Use checkpoint for independently useful milestones, then continue on this branch. Only finish signals final delivery; call it with evidence even if the last checkpoint covers HEAD.${recovery} Only titles beginning with [non-code] allow findings and evidence instead of a commit. Neither an ordinary response nor a clean worktree signals completion.

${updates}`;
}
