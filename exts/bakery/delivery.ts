import { realpathSync } from "node:fs";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { realPathOf } from "../auto-approve/realpath.ts";
import { expandHome } from "../backlog/repo.ts";
import type { BacklogItem, StoreSnapshot } from "../backlog/store.ts";
import { deliveryMode } from "../../bakery/model.ts";
import { pending } from "../backlog/threads.ts";
import { checkout, land } from "./local.ts";

export const deliverySchema = Type.Object({
	summary: Type.String({ description: "Delivered changes or investigation findings" }),
	validation: Type.String({ description: "Validation performed and results, or concrete supporting evidence" }),
	integration: Type.String({ description: "Integration notes or handoff" }),
}, { additionalProperties: false });

function verifyGit(item: BacklogItem, cwd: string) {
	const { base, branch } = item.bakery ?? {};
	if (!branch || !base || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) throw new Error("Missing task branch or baseline commit");
	const git = checkout(cwd);
	const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
	if (common !== join(realpathSync(expandHome(item.repos[0])), ".git")) throw new Error("Wrong task repository");
	if (git("symbolic-ref", "-q", "HEAD") !== `refs/heads/${branch}`) throw new Error(`Expected task branch ${branch}`);
	if (git("status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none")) throw new Error("Task worktree is not clean");
	const commit = git("rev-parse", "HEAD");
	git("merge-base", "--is-ancestor", base, commit);
	const [before, after] = git("rev-parse", `${base}^{tree}`, `${commit}^{tree}`).split("\n");
	if (before === after) throw new Error("No committed changes from the task baseline");
	return { branch, commit };
}

export async function finish(item: BacklogItem, snapshot: StoreSnapshot, cwd: string, input: Static<typeof deliverySchema>, target?: string, prepared?: string) {
	for (const { item: child } of snapshot.items.values()) {
		if (child.parent === item.id && child.status !== "done" && child.status !== "dropped") {
			throw new Error(`Unfinished child ${child.id}`);
		}
	}
	if (pending(snapshot).some(q => q.origin === item.id || q.recipient === item.id)) throw new Error("Outstanding questions");
	const { summary, validation, integration } = input;
	if (!summary.trim() || !validation.trim() || !integration.trim()) throw new Error("Summary, validation evidence and integration notes required");
	const mode = deliveryMode(snapshot, item);
	if (mode === "pr") throw new Error("Draft PR delivery is not available yet");
	if (mode !== process.env.BAKERY_DELIVERY) throw new Error("Delivery authority changed; restart task");
	if (item.bakery?.landing && mode !== "local") throw new Error("Recover the interrupted local landing first");
	const result = mode === "findings" ? undefined : verifyGit(item, cwd);
	if (mode === "local" && result) {
		if (!target || target !== process.env.BAKERY_TARGET) throw new Error("Default branch changed; restart task");
		const root = realpathSync(expandHome(item.repos[0]));
		if (root === realpathSync(cwd)) throw new Error("Expected a separate task worktree");
		for (const { item: other } of snapshot.items.values()) {
			if (other.id !== item.id && other.bakery?.landing && other.repos.some(repo => realPathOf(expandHome(repo)) === root)) {
				throw new Error(`Recover the interrupted landing of ${other.id} first`);
			}
		}
		const next = await land(item, root, cwd, target, result.commit, prepared);
		if (next) return next;
		result.branch = target;
	}
	((item.bakery ??= {}).deliveries ??= []).push({
		summary, validation, integration, repo: item.repos[0], at: new Date().toISOString(), ...result,
	});
	item.status = "done";
}
