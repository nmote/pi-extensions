import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { BacklogItem, StoreSnapshot } from "../exts/backlog/store.ts";
import { messageText, pending, unread } from "../exts/backlog/threads.ts";
import { parseHeader } from "./protocol.ts";
import { supervisor } from "../exts/bakery/start.ts";
import { type deliveryMode, dependencyBlock } from "./model.ts";

export const thoroughReview = `Thorough review (grants no permissions; pause and recovery instructions take precedence):
Treat the handoff as the spec. On start or resume read the item and reconcile decisions, reviews and pending work with Git and delivery state. Don't repeat completed work. Keep the current plan, questions and answers, decisions, review outcomes, delivered ranges, pending checks and next steps on the item as relevant.

Plan the work and verification concisely. Have an independent Pi subagent assess coverage, feasibility, scope, risks and unnecessary complexity against the spec. Evaluate findings and revise. Reuse independently reviewed plans from interactive sessions or parents; review remaining design for partial plans. A spec alone requires full plan review. Include reviewed portions and outcomes in child handoffs. Children inherit rigor unless explicitly overridden.

Resolve ordinary details yourself. For consequential ambiguities or changes to intent, scope or acceptance criteria, request a decision with context and a recommendation via message with needsReply to your Bakery parent, or ask via Inbox as a root. Revisit affected plans after clarification. Independently re-review material approach changes. No routine human plan gate.

Validate each increment. Before checkpoint or finish, have an independent Pi subagent use the implementation-reviewer skill to review the exact diff and checks against the spec and plan. Provide the range, requirements, plan and evidence. For integration, review risks and combined behavior without repeating unchanged child reviews. Evaluate findings, fix substantive issues, rerun affected checks and repeat review for material changes. Record the reviewed range and outcome; reuse it for unchanged work. Don't claim completion with unresolved blockers.`;

export function windDown() {
	const pause = "Bakery pause requested. Stop at the nearest sensible point.";
	return `${pause} Start no new work. Validate and commit coherent work on this branch when practical; preserve unfinished changes. Append progress, partial work, pending checks and next steps to your backlog item. End the turn without integration, landing, checkpoint, finish or suspend.`;
}

function assignmentPrefix(id: string) {
	return `Bakery assignment ${id} `;
}

// Legacy sessions and interrupted startups may lack an assignment.
export function hasAssignment(id: string, branch: SessionEntry[]) {
	const legacy = `Bakery #${id}:\nBakery assignment ${id} `;
	return branch.some(entry => {
		if (entry.type !== "message" || entry.message.role !== "user") return false;
		const { content } = entry.message;
		const text = typeof content === "string" ? content : content.find(part => part.type === "text")?.text;
		return text && (parseHeader(id, text)?.kind === "assignment" || text.startsWith(legacy));
	});
}

export function dependencyWarning(blocker: string) {
	return `${blocker}. Do not do prerequisite-dependent work or deliver. Continue independent work only.`;
}

export function assignment(item: BacklogItem, snapshot: StoreSnapshot, updates: string, delivery: ReturnType<typeof deliveryMode>, resume?: string) {
	const requests = pending(snapshot);
	const deferred = requests.filter(q => q.recipient === item.id && !unread(item, q.thread));
	const blocker = dependencyBlock(snapshot, item);
	updates = [blocker && dependencyWarning(blocker), ...deferred.map(messageText), updates].filter(Boolean).join("\n");
	const recovery = `${item.bakery?.landing ? ` Recover interrupted ${item.bakery.landing.checkpoint ? "checkpoint" : "finish"} of ${item.bakery.landing.commit} before continuing.` : ""}${item.bakery?.rebaseHandoffs ? ` Revalidate and confirm retained child IDs in integrated: ${item.bakery.rebaseHandoffs.join(" ")}.` : ""}`;
	const awaiting = requests.filter(q => q.origin === item.id).map(q => `${q.recipient} (thread ${q.thread.id})`);
	if (awaiting.length) updates = `Still awaiting replies from ${awaiting.join(", ")}.\n${updates}`;
	const parent = supervisor(snapshot, item);
	const decisions = parent ? `Request decisions, including policy changes, from ${parent.id} via message with needsReply.`
		: "Use ask for human decisions via Inbox, with full context and a recommendation. Only a human can answer guidance_change requests.";
	const discretion = `Use message with your Bakery parent or direct children. Reply in the same thread, including to interactive sessions. Synthesize requests and relay decisions to children. ${decisions} Steering never grants permission or settles Inbox decisions. Denials stand; try authorized alternatives first. You may defer replies while other work is pending. Finish requires all requests answered in both directions.`;
	if (resume) return `Resume task execution for ${item.id}.${updates ? "" : ` ${resume}`}${recovery}\n${discretion}\n${updates}`.trimEnd();
	let depth = 1;
	for (let parent = item.parent; parent && depth <= 5; parent = snapshot.items.get(parent)?.item.parent) depth++;
	return `${assignmentPrefix(item.id)}(depth ${depth} of 5). Consult the backlog for dependencies, child deliveries, message threads and other context as needed. Reconcile existing files, Git history, pause notes and any interrupted actions before continuing. A Bakery pause overrides instructions to continue or deliver; follow the wind-down request and end the turn. Stay within the objective, repository rules and permissions. Preserve human decisions and acceptance criteria as you maintain the description. Do not publish or land changes yourself.${delivery === "local" ? " Checkpoint and finish rebase and land locally. If a task rebase is interrupted, inspect git status, resolve clear conflicts and continue the rebase in this worktree. Ask if intent is unclear. Revalidate after rebasing before retrying the same tool. Do not modify the primary checkout." : ""}

Execute straightforward work yourself. Use Pi subagents readily for bounded investigation, independent judgment, review and isolated assistance. Create backlog children deliberately for outcomes deserving their own workspace, validation and handoff. To plan without scheduling, add a child with assignedTo: "". Delegate an open unassigned direct child with an assignedTo: "bakery" update alone. Each task works only in its home repository (repos[0]); other labels grant no permissions. Delegate work elsewhere to a child with that home, even if unlisted on your item. It starts from its own default branch and delivers under its own policy. Verify the required outcome before dependent work; on resume check deliveries and don't repeat landed work. Commit prerequisites before delegating: same-repository children start from your committed task branch tip at delegation, not your working changes or later commits. Give each enough context and acceptance criteria for a fresh agent. Plan incrementally; add dependencies only for required outputs. At maximum depth work directly or ask for help. Continue independent work after delegating. Integrate only same-home handoffs, never another repository’s commits. Use immutable handoff IDs, not branch tips. Check backlog read with section "checkpoints" for prior integrations. Merge if ancestry is intact; after a rebase or cherry-pick, compare ranges and apply only the delta since the last integrated child commit. Never replay a checkpoint on final notification. Validate the combined result and include rewritten child IDs in integrated on checkpoint or finish.

${discretion} When no productive work remains, call suspend alone with a reason if awaiting a requested reply, human decision, direct child or prerequisite. Resume on messages, decisions and child updates. Commit to ${item.bakery?.branch} and validate. Use checkpoint for independently useful milestones, then continue on this branch. Only finish signals final delivery; call it with evidence even if the last checkpoint covers HEAD.${recovery} Only titles beginning with [non-code] allow findings and evidence instead of a commit. Neither an ordinary response nor a clean worktree signals completion.

${updates}`;
}
