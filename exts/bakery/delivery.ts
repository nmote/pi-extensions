import { realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "typebox";
import { realPathOf } from "../auto-approve/realpath.ts";
import { expandHome } from "../backlog/repo.ts";
import { assertAvailable, type BacklogItem, type StoreSnapshot } from "../backlog/store.ts";
import { deliveryMode } from "../../bakery/model.ts";
import { prerequisiteSchema } from "../backlog/pr-state.ts";
import { pullRequestUrl, recordPullRequests } from "../backlog/pull-requests.ts";
import { ownedPR } from "../backlog/supervision.ts";
import { handoffParent, pending, pullRequestSchema } from "../backlog/threads.ts";
import { checkout, land, landedCheckpoint, pin } from "./local.ts";

export const deliverySchema = Type.Object({
	merged: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "PR finish only: URLs of all owned PRs independently verified merged on GitHub. Include evidence in validation." })),
	mergedBranches: Type.Optional(Type.Array(Type.Object({ url: Type.String(), headRef: Type.String({ pattern: "\\S" }), target: Type.String({ pattern: "\\S" }) }, { additionalProperties: false }),
		{ description: "PR finish: verified head and target branch names at merge for each owned PR, for stack retargeting." })),
	pullRequests: Type.Optional(Type.Array(Type.Object({
		...pullRequestSchema.properties,
		target: Type.Optional(Type.String({ description: "Verified intended base branch; required on first autonomous publication." })),
		prerequisite: Type.Optional(Type.Object(prerequisiteSchema.properties, {
			additionalProperties: false, description: "Autonomous stack: lower PR URL and intended destination after it merges. Supply at first publication only.",
		})),
	}, { additionalProperties: false }), { minItems: 1, description: "Required only for PR delivery: verified references for this publication" })),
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
	const landed = target ? landedCheckpoint(item, target) : item.status === "in_review" ? item.bakery?.deliveries?.at(-1)?.commit : undefined;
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
		child.parent === item.id || (child.bakery?.handoffTo === item.id && handoffParent(snapshot, child) === item.id));
}

// The parent's validated result owns the receipt, not the scheduler's notification cursor.
function receipts(item: BacklogItem, snapshot: StoreSnapshot, cwd: string, into: string, integrated: string[] = []) {
	const git = checkout(cwd);
	const explicit = new Set(integrated);
	const additions = [];
	for (const child of children(item, snapshot)) {
		assertAvailable(snapshot, child.id);
		if (child.repos[0] !== item.repos[0] || handoffParent(snapshot, child) !== item.id) continue;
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
	action: "checkpoint" | "deliver" | "finish", target?: string, prepared?: string) {
	assertAvailable(snapshot, item.id);
	const checkpoint = action === "checkpoint", finish = action === "finish";
	const delivered = item.status === "in_review" && !!item.bakery?.deliveries?.length;
	if (action === "deliver" && delivered) throw new Error("Already delivered; use checkpoint for follow-up or finish when complete");
	if (!checkpoint) {
		const required = new Set(children(item, snapshot));
		for (const child of required) {
			assertAvailable(snapshot, child.id);
			if (finish) for (const descendant of children(child, snapshot)) required.add(descendant);
			if (child.status !== "done" && child.status !== "dropped" && (finish || child.status !== "in_review")) throw new Error(`Unfinished child ${child.id}`);
		}
		if (pending(snapshot).some(q => q.origin === item.id || q.recipient === item.id)) throw new Error("Outstanding questions or message replies");
	}
	if (!input.summary.trim() || !input.validation.trim() || !input.integration.trim()) throw new Error("Summary, validation evidence and integration notes required");
	const mode = deliveryMode(snapshot, item);
	if (mode !== process.env.BAKERY_DELIVERY) throw new Error("Delivery authority changed; restart task");
	if (mode === "pr" && !(finish && delivered) && !input.pullRequests?.length) throw new Error("PR delivery requires verified pullRequests");
	if (mode === "pr" && finish) {
		const owned = new Set([...item.bakery?.pullRequests ?? [], ...input.pullRequests ?? []].map(ref => pullRequestUrl(ref.url)));
		const merged = new Set(input.merged?.map(pullRequestUrl));
		if (!owned.size || merged.size !== owned.size || [...owned].some(url => !merged.has(url))) throw new Error("Verify merged URLs for every owned PR before finish");
		const branches = input.mergedBranches?.map(ref => pullRequestUrl(ref.url)) ?? [];
		if (new Set(branches).size !== branches.length || branches.some(url => !owned.has(url))) throw new Error("Expected unique owned merged branches");
	} else if (input.merged || input.mergedBranches) throw new Error("Only PR finish accepts merged URLs");
	if (mode !== "pr" && input.pullRequests !== undefined) throw new Error("Only PR delivery accepts pullRequests");
	const data = item.bakery ??= {};
	if (data.landing && mode !== "local") throw new Error("Recover the interrupted local landing first");
	const evidence = data.landing?.evidence ?? input;
	const { summary, integration, integrated } = evidence;
	const validation = input.merged ? `${evidence.validation}\nVerified merged: ${input.merged.join(", ")}` : evidence.validation;
	const repo = item.repos[0];
	const record = { summary, validation, integration, repo, at: new Date().toISOString() };
	if (mode === "findings") {
		if (checkpoint || integrated?.length) throw new Error("Checkpoints and integrations require a code task");
		if (!delivered) (data.deliveries ??= []).push(record);
	} else {
		const result = verifyGit(item, cwd, mode === "pr", target);
		const additions = receipts(item, snapshot, cwd, result.commit, integrated);
		if (data.rebaseHandoffs && !integrated && data.rebaseHandoffs.some(id => !additions.some(r => r.commit === id))) {
			throw new Error(`Confirm which rebased child commits remain integrated via integrated (empty array for none): ${data.rebaseHandoffs.join(" ")}`);
		}
		const previous = data.deliveries?.at(-1);
		const unchanged = finish && delivered && previous?.commit === result.commit && previous.repo === repo &&
			previous.branch === (target ?? result.branch) && !data.landing;
		const point = data.checkpoints?.at(-1);
		const published = finish && delivered && point?.commit === result.commit && point.repo === repo &&
			point.branch === (target ?? result.branch) && !data.landing && point.at >= previous!.at;
		if (mode === "local") {
			if (!target || target !== process.env.BAKERY_TARGET) throw new Error("Default branch changed; restart task");
			const root = realpathSync(expandHome(repo));
			if (root === realpathSync(cwd)) throw new Error("Expected a separate task worktree");
			for (const { item: other } of snapshot.items.values()) {
				if (other.id !== item.id && other.bakery?.landing && realPathOf(expandHome(other.repos[0])) === root) {
					throw new Error(`Recover the interrupted landing of ${other.id} first`);
				}
			}
			if (unchanged || published) checkout(root)("--no-replace-objects", "merge-base", "--is-ancestor", result.commit, `refs/heads/${target}`);
			const next = unchanged || published ? undefined : await land(item, root, cwd, target, result.commit, { checkpoint, deliver: action === "deliver", evidence }, prepared);
			if (next?.rebase) {
				const ids = additions.map(r => r.commit);
				if (ids.length) data.rebaseHandoffs = ids;
				return { ...next, confirm: ids.length ? ` Confirm retained child IDs in integrated: ${ids.join(" ")}` : "" };
			}
			if (next) return next;
			result.branch = target;
		} else if (!unchanged && !published) pin(cwd, "handoffs", result.commit);
		const pullRequests = mode === "pr" && input.pullRequests ? recordPullRequests(item, snapshot, input.pullRequests, finish) : published ? point.pullRequests : undefined;
		if (mode === "pr" && !unchanged && !pullRequests) throw new Error("PR delivery requires verified pullRequests");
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
		if (!unchanged) (data.deliveries ??= []).push({ ...record, ...result, pullRequests });
	}
	if (finish) {
		if (delivered) {
			(data.completions ??= []).push({ summary, validation, integration, at: record.at });
			delete data.deliveries!.at(-1)!.cleanup;
		}
		for (const { url } of data.pullRequests ?? []) {
			const branches = input.mergedBranches?.find(ref => pullRequestUrl(ref.url) === url);
			ownedPR(item, url).verified = branches ? { headRef: branches.headRef, target: branches.target } : true;
		}
		delete data.followUp;
		item.status = "done";
	} else {
		data.followUp = true;
		item.status = "in_review";
		return { delivered: true };
	}
}
