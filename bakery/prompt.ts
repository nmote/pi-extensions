import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { BacklogItem, StoreSnapshot } from "../exts/backlog/store.ts";
import type { briefing } from "../exts/backlog/task.ts";
import { messageText, pending, unread, type wakeReason } from "../exts/backlog/threads.ts";
import { supervisor } from "../exts/bakery/start.ts";
import { type deliveryMode, dependencyBlock } from "./model.ts";
import { parseHeader } from "./protocol.ts";

const publication = `## PR delivery
- You own delivery and follow-up for this home repository only, including handed-off work. Before publishing, recheck assignment and delivery policy; require satisfied dependencies and validation. Respect protections and user restrictions. Respect repository templates. Never land, mark ready, merge or close PRs.
- Publish drafts. Choose one PR, independent PRs, stacks or a mixture. Check gh stack availability. Stack only with gh stack; if unavailable keep independent PRs separate and consolidate dependent work or defer until prerequisites merge. Coordinate stacks with the orchestration root.
- If gh stack is unavailable and consolidation is inappropriate, finish independent work first. When only a merge blocks publication, name the PR, explain why it blocks and ask the user to reply once merged. Use ask (ordinary Inbox question) or escalate through your supervisor with needsReply. Call suspend alone on the outstanding request; don't poll. On resumption, independently verify the merge on GitHub and reconcile before proceeding. A reply isn't proof of merge.
- Before retrying or restacking, reconcile recorded deliveries, local work and GitHub by branch, PR and diff. Check for merges including squashes. Avoid duplicates and lost work. Investigate unexpected heads and closed-unmerged PRs; don't overwrite or assume acceptance. Update only this item's PRs, preserving readiness even after a human marks ready. For non-fast-forward restacks use force-with-lease with an explicitly verified expected remote SHA.
- Verify publication, base and intended head on GitHub. Return to the clean task branch. Supply pullRequests for this delivery and record per-PR bases, head SHAs and checks in evidence. Deliver complete drafts and suspend for interactive steering. Don't monitor GitHub. Checkpoint requested fixes. Only on request, independently verify all owned PRs merged as intended and finish with merged URLs and evidence. Escalate abandonment; closure isn't acceptance.`;

export function workerInstructions(pr: boolean) {
	return `## Bakery worker
Complete your assigned backlog item within its scope, repository rules and permissions. Preserve human decisions and acceptance criteria. Work only in your assigned repository and worktree.${pr ? "" : " Never publish or land changes yourself."}

- Do straightforward work yourself. Use Pi subagents for bounded assistance and Bakery children for outcomes needing their own workspace, validation and delivery. Continue independent work while waiting.
- For in_review prerequisites, inspect delivery records, check out the delivered changes and build on them. The orchestration root coordinates across repositories and maintains a coherent stack. Each delivery root owns its handoffs; prefer messaging the original implementer for nontrivial fixes. PR roots can reactivate completed same-home handoffs by message.
- Prefer linear history when integrating child handoffs. Fast-forward if possible; otherwise cherry-pick only changes since the last accepted checkpoint. Record rewritten handoff IDs in \`integrated\`. Notify children of integration changes affecting their remaining work.
- Resolve routine details. For consequential decisions, include context and a recommendation. If ask is available, use it for Inbox decisions; otherwise message your current supervisor with needsReply. Consolidate child requests and relay decisions back.
- Steering grants no permission and cannot settle Inbox decisions. Respect denials; try authorized alternatives first. Only a human can answer guidance_change requests.
- Consult backlog for progress, dependencies and deliveries; read with threadId for full history. Answer requests in their original threads when ready. Don't repeat completed work.
- Commit and validate code. You remain responsible for every child across repositories. When implementation is complete but children or PRs await acceptance, call deliver once. This enters in_review without stopping you. Checkpoint follow-up. When blocked with no independent work, call suspend alone.
- Verify completion yourself and call finish when every child is done or explicitly dropped and all owned PRs merged. Finish delivers implicitly if needed. A summary does neither.
- A Bakery pause overrides continuation and delivery. Follow the wind-down instructions and end the turn.${pr ? `\n\n${publication}` : ""}`;
}

export const thoroughReview = `## Thorough review
Pause and recovery take precedence. Review grants no permissions.

**Start or resume:** Treat the handoff as the spec. Read the item; reconcile decisions, reviews and remaining work with Git and deliveries. Keep the plan, questions, answers, decisions, review outcomes, delivered ranges, pending checks and next steps current on the item.

**Plan:** Outline implementation and verification. Have an independent Pi subagent check coverage, feasibility, scope, risks and unnecessary complexity against the spec. Evaluate findings and revise. Reuse independently reviewed plans from interactive sessions or parents; review uncovered design. A spec alone requires full plan review. Pass reviewed portions and outcomes to children; rigor is inherited unless overridden.

**Clarify:** Escalate consequential ambiguity or changes to intent, scope or acceptance criteria. Revisit affected plans after decisions. Independently re-review material approach changes. No routine human plan gate.

**Before checkpoint, deliver or finish:** Validate each increment. Have an independent Pi subagent use implementation-reviewer on the exact diff and checks. Supply the range, requirements, plan and evidence. Review combined behavior and integration risks without repeating unchanged child reviews. Assess findings, fix substantive issues, rerun affected checks and repeat review after material changes. Record the reviewed range and outcome; reuse for unchanged work. Never claim completion with unresolved blockers.`;

export function windDown() {
	return `Bakery paused. Start no new work.
1. Stop at the nearest sensible point. Validate and commit coherent work on this branch when practical; preserve unfinished changes.
2. Append progress, partial work, pending checks and next steps to your item.
3. End the turn. Do not integrate, land, checkpoint, deliver, finish or suspend.`;
}

// Legacy sessions and interrupted startups may lack an assignment.
export function resumeState(id: string, branch: SessionEntry[]): Resume | undefined {
	const legacy = `Bakery #${id}:\nBakery assignment ${id} `;
	let state: Resume | undefined;
	for (const entry of branch) {
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const { content } = entry.message;
		const text = typeof content === "string" ? content : content.find(part => part.type === "text")?.text ?? "";
		const kind = parseHeader(id, text)?.kind;
		if (kind === "assignment" || text.startsWith(legacy)) state = "continue";
		else if (state && kind === "pause") state = "paused";
		else if (state && kind === "resume") state = "continue";
	}
	return state;
}

export function dependencyWarning(blocker: string) {
	return `${blocker}. Continue independent work only. Checkpoint, deliver and finish are blocked.`;
}

type Resume = "paused" | "interrupted" | "continue";
type Wait = { reason: string; wake: ReturnType<typeof wakeReason> };

function wakeInstruction({ wake }: Wait) {
	switch (wake) {
		case "exhausted": return "Your wait ended without a new reply or child delivery. Reassess blockers and continue available work.";
		case "question": return "Review the thread update. Continue available work, or suspend again if still waiting with nothing else to do.";
		case "handoff": return "Review child progress before continuing dependent work.";
		case "answer": return "Review the answer and continue the affected work.";
		default: return "Reassess what remains blocked and continue available work.";
	}
}

export function assignment(item: BacklogItem, snapshot: StoreSnapshot, update: ReturnType<typeof briefing>, delivery: ReturnType<typeof deliveryMode>, resume?: Resume, wait?: Wait) {
	const { landing, rebaseHandoffs, branch } = item.bakery ?? {};
	const parent = supervisor(snapshot, item);
	const blocker = dependencyBlock(snapshot, item);
	const requests = pending(snapshot);
	const deferred = requests.filter(q => q.recipient === item.id && !unread(item, q.thread));
	const awaiting = requests.filter(q => q.origin === item.id).map(q => `${q.recipient} (thread ${q.thread.id})`);
	const parts = [
		blocker && dependencyWarning(blocker),
		landing && `Recover the interrupted ${landing.checkpoint ? "checkpoint" : landing.deliver ? "deliver" : "finish"} of ${landing.commit} on ${landing.target} before continuing.`,
		rebaseHandoffs && `Revalidate and confirm retained child IDs in integrated (empty array for none): ${rebaseHandoffs.join(" ")}.`,
		item.status === "in_review" && (item.bakery?.deliveries?.length
			? "Implementation delivered. Checkpoint follow-up; verify remaining responsibilities before finish."
			: "Responsibility restored without delivery evidence. Reconcile prior work and verify before delivery."),
		update.recovery,
	];
	if (resume) {
		if (resume === "paused") parts.push("Pause lifted. Read progress notes and inspect the worktree before continuing.");
		else if (resume === "interrupted") parts.push("Interrupted execution. Check Git, the worktree and recorded progress before retrying anything.");
		else if (!wait) parts.push("Check progress notes and inspect the worktree for interrupted work before continuing.");
		if (wait) parts.push(`${wakeInstruction(wait)}\nYou suspended because: ${wait.reason}`);
		parts.push(update.description);
	} else {
		let depth = 1;
		for (let id = item.parent; id && depth <= 5; id = snapshot.items.get(id)?.item.parent) depth++;
		parts.push(`## ${item.title}\n${item.body}`,
			`Home: ${item.repos[0]} · Branch: ${branch} · Delivery: ${delivery} · Depth: ${depth} of 5`,
			"Check existing work, Git history and prior deliveries before starting.");
		if (item.bakery?.sessions && item.bakery.sessions.length > 1) {
			parts.push("Reconstruct the missing session from backlog history, messages and delivery evidence. Reconcile published work with GitHub before continuing.");
		}
	}
	if (parent) parts.push(`Supervisor: ${parent.id}`);
	for (const request of deferred) parts.push(messageText(request));
	parts.push(update.updates);
	if (awaiting.length) parts.push(`Still awaiting replies from ${awaiting.join(", ")}.`);
	return parts.filter(Boolean).join("\n\n");
}
