import type { BacklogItem, StoreSnapshot } from "../exts/backlog/store.ts";
import { pending } from "../exts/backlog/threads.ts";
import type { deliveryMode, Dispatch } from "./model.ts";

export function assignment(item: BacklogItem, snapshot: StoreSnapshot, mode: Dispatch["mode"], updates: string, delivery: ReturnType<typeof deliveryMode>) {
	if (mode === "answer") {
		const requests = pending(snapshot).filter(q => q.recipient === item.id);
		return `Bakery supervisor dispatch for ${item.id}. Only answer or escalate these questions, then stop. Do not work on implementation or change your previous wait.\n${JSON.stringify(requests)}`;
	}
	const children = [...snapshot.items.values()].map(s => s.item).filter(c => c.parent === item.id);
	let depth = 1;
	for (let parent = item.parent; parent && depth <= 5; parent = snapshot.items.get(parent)?.item.parent) depth++;
	return `Bakery assignment ${item.id} (depth ${depth} of 5). Read the item, including answers, dependencies and delivered children. Reconcile existing files, Git history and any interrupted actions before continuing. Stay within the objective, repository rules and permissions. Preserve human decisions and acceptance criteria as you maintain the description. Do not publish or land changes yourself.${delivery === "local" ? " Finish rebases and lands locally. If a task rebase is interrupted, inspect git status, resolve clear conflicts and continue the rebase in this worktree. Ask if intent is unclear. Revalidate before retrying finish. Do not modify the primary checkout." : ""}

Execute straightforward work yourself. Use Pi subagents readily for bounded investigation, independent judgment, review and isolated assistance. Create backlog children deliberately for outcomes deserving their own workspace, validation and handoff. Give each enough context and acceptance criteria for a fresh agent. Plan incrementally; add dependencies only for required outputs. At maximum depth work directly or ask for help. Continue independent work after delegating. Integrate results from child and prerequisite branches into your task branch as needed. You own the combined result.

Use ask for decisions. Denials stand; try authorized alternatives first, then ask Nat for a guidance_change if necessary. When no productive work remains, suspend until an answer or child completion. Commit to ${item.bakery?.branch}, validate, and call finish with delivery evidence. Only titles beginning with [non-code] allow findings and evidence instead of a commit. Neither an ordinary response nor a clean worktree signals completion.

Children: ${children.map(c => `${c.id} ${c.status} ${c.title}`).join("; ") || "none"}
${updates}`;
}
