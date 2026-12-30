import { realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "typebox";
import { realPathOf } from "../auto-approve/realpath.ts";
import { expandHome } from "../backlog/repo.ts";
import { assertAvailable, type BacklogItem, type StoreSnapshot } from "../backlog/store.ts";
import { deliveryMode } from "../../bakery/model.ts";
import { recordPullRequests } from "../backlog/pull-requests.ts";
import { handoffParent, pending, pullRequestSchema } from "../backlog/threads.ts";
import { checkout, land, landedCheckpoint, pin } from "./local.ts";

export const deliverySchema = Type.Object({
	pullRequests: Type.Optional(Type.Array(pullRequestSchema, { minItems: 1, description: "Required only for PR delivery: verified references for this publication" })),
	summary: Type.String({ description: "Concise parent-facing outcome, key caveats and recommended next steps" }),
	validation: Type.String({ description: "Detailed verification evidence, including checks and results" }),
	integration: Type.String({ description: "Full findings, integration guidance and supporting detail" }),
	integrated: Type.Optional(Type.Array(Type.String(), { description: "Full child commit IDs integrated by cherry-pick, rebase or manual resolution. Ancestors are detected automatically." })),
}, { additionalProperties: false });

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function verifyGit(item: BacklogItem, cwd: string, pr: boolean, target?: string) {
	const { base, branch } = item.bakery ?? {};
	if (!branch || !base || !oid.test(base)) throw new Error("Missing task branch or baseline commit");
	const git = checkout(cwd);
	const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
	if (common !== join(realpathSync(expandHome(item.repos[0])), ".git")) throw new Error("Wrong task repository");
	if (git("symbolic-ref", "-q", "HEAD") !== `refs/heads/${branch}`) throw new Error(`Expected task branch ${branch}`);
	if (git("status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none")) throw new Error("Task worktree is not clean");
	const commit = git("rev-parse", "HEAD");
	// Independent PRs, restacks and squash merges need not advance the task branch.
	if (pr) return { branch, commit };
	git("merge-base", "--is-ancestor", base, commit);
	const landed = target && landedCheckpoint(item, target);
	if (landed) {
		if (!oid.test(landed)) throw new Error("Invalid landed checkpoint");
		git("merge-base", "--is-ancestor", landed, commit);
	} else {
		const [before, after] = git("rev-parse", `${base}^{tree}`, `${commit}^{tree}`).split("\n");
		if (before === after) throw new Error("No committed changes from the task baseline");
	}
	return { branch, commit };
}

function children(item: BacklogItem, snapshot: StoreSnapshot) {
	return Array.from(snapshot.items.values(), entry => entry.item).filter(child =>
		(child.parent === item.id || child.bakery?.handoffTo === item.id) && handoffParent(snapshot, child) === item.id);
}

// The parent's validated result owns the receipt, not the scheduler's notification cursor.
function receipts(item: BacklogItem, snapshot: StoreSnapshot, cwd: string, into: string, integrated: string[] = []) {
	const git = checkout(cwd);
	const explicit = new Set(integrated);
	const additions = [];
	for (const child of children(item, snapshot)) {
		assertAvailable(snapshot, child.id);
		if (child.repos[0] !== item.repos[0]) continue;
		const commits = new Set<string>();
		for (const d of child.bakery?.checkpoints ?? []) {
			if (d.recipient === item.id && d.repo === item.repos[0]) commits.add(d.commit);
		}
		const final = child.bakery?.deliveries?.at(-1);
		if (final?.commit && final.repo === item.repos[0] && final.branch === `bakery-${child.id}`) commits.add(final.commit);
		for (const commit of commits) {
			const acknowledged = explicit.delete(commit);
			if (item.bakery?.integrations?.some(r => r.child === child.id && r.commit === commit)) continue;
			if (!oid.test(commit)) throw new Error(`Invalid handoff from ${child.id}`);
			if (acknowledged || !git("--no-replace-objects", "rev-list", "-1", `${commit}^{commit}`, `^${into}`)) {
				additions.push({ child: child.id, commit, into });
			}
		}
	}
	if (explicit.size) throw new Error(`Unknown child handoff: ${[...explicit].join(", ")}`);
	return additions;
}

export async function deliver(item: BacklogItem, snapshot: StoreSnapshot, cwd: string, input: Static<typeof deliverySchema>,
	action: "checkpoint" | "finish", target?: string, prepared?: string) {
	assertAvailable(snapshot, item.id);
	const checkpoint = action === "checkpoint";
	if (!checkpoint) {
		for (const child of children(item, snapshot)) {
			assertAvailable(snapshot, child.id);
			if (child.status !== "done" && child.status !== "dropped" && child.status !== "in_review") throw new Error(`Unfinished child ${child.id}`);
		}
		if (pending(snapshot).some(q => q.origin === item.id || q.recipient === item.id)) throw new Error("Outstanding questions or message replies");
	}
	if (!input.summary.trim() || !input.validation.trim() || !input.integration.trim()) throw new Error("Summary, validation evidence and integration notes required");
	const mode = deliveryMode(snapshot, item);
	if (mode !== process.env.BAKERY_DELIVERY) throw new Error("Delivery authority changed; restart task");
	if (mode === "pr" && !input.pullRequests?.length) throw new Error("PR delivery requires verified pullRequests");
	if (mode !== "pr" && input.pullRequests !== undefined) throw new Error("Only PR delivery accepts pullRequests");
	const data = item.bakery ??= {};
	if (data.landing && mode !== "local") throw new Error("Recover the interrupted local landing first");
	const evidence = data.landing?.evidence ?? input;
	const { summary, validation, integration, integrated } = evidence;
	const repo = item.repos[0];
	const record = { summary, validation, integration, repo, at: new Date().toISOString() };
	if (mode === "findings") {
		if (checkpoint || integrated?.length) throw new Error("Checkpoints and integrations require a code task");
		(data.deliveries ??= []).push(record);
	} else {
		const result = verifyGit(item, cwd, mode === "pr", target);
		const additions = receipts(item, snapshot, cwd, result.commit, integrated);
		if (data.rebaseHandoffs && !integrated && data.rebaseHandoffs.some(id => !additions.some(r => r.commit === id))) {
			throw new Error(`Confirm which rebased child commits remain integrated via integrated (empty array for none): ${data.rebaseHandoffs.join(" ")}`);
		}
		if (mode === "local") {
			if (!target || target !== process.env.BAKERY_TARGET) throw new Error("Default branch changed; restart task");
			const root = realpathSync(expandHome(repo));
			if (root === realpathSync(cwd)) throw new Error("Expected a separate task worktree");
			for (const { item: other } of snapshot.items.values()) {
				if (other.id !== item.id && other.bakery?.landing && realPathOf(expandHome(other.repos[0])) === root) {
					throw new Error(`Recover the interrupted landing of ${other.id} first`);
				}
			}
			const next = await land(item, root, cwd, target, result.commit, { checkpoint, evidence }, prepared);
			if (next?.rebase) {
				const ids = additions.map(r => r.commit);
				if (ids.length) data.rebaseHandoffs = ids;
				return { ...next, confirm: ids.length ? ` Confirm retained child IDs in integrated: ${ids.join(" ")}` : "" };
			}
			if (next) return next;
			result.branch = target;
		} else pin(cwd, "handoffs", result.commit);
		const pullRequests = mode === "pr" ? recordPullRequests(item, snapshot, input.pullRequests!) : undefined;
		delete data.rebaseHandoffs;
		if (additions.length) (data.integrations ??= []).push(...additions);
		if (checkpoint) {
			const recipient = mode === "branch" ? handoffParent(snapshot, item)! : mode;
			const last = data.checkpoints?.at(-1);
			if (last?.commit !== result.commit || last.recipient !== recipient || last.branch !== result.branch || last.repo !== repo ||
				(pullRequests && (!isDeepStrictEqual(last.pullRequests, pullRequests) || last.summary !== summary || last.validation !== validation || last.integration !== integration))) {
				(data.checkpoints ??= []).push({ ...record, ...result, recipient, pullRequests, accepted: mode === "local" ? result.commit : undefined });
			}
			return { checkpoint: result.commit };
		}
		(data.deliveries ??= []).push({ ...record, ...result, pullRequests });
	}
	delete data.followUp;
	item.status = mode === "pr" ? "in_review" : "done";
}
