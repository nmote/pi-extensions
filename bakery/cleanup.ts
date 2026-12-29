import { execFileSync } from "node:child_process";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { BacklogItem, BacklogStore } from "../exts/backlog/store.ts";
import { mutateTask } from "../exts/backlog/task.ts";
import { checkout, withRepoLock } from "../exts/bakery/local.ts";
import { provisioningSignal, releaseLocked, removeLocked } from "../exts/worktrees/git.ts";
import type { deliveryMode } from "./model.ts";
import type { workspace } from "./workspace.ts";

type Workspace = Awaited<ReturnType<typeof workspace>>;

function landed(ws: Workspace, commit: string) {
	const git = checkout(ws.repo);
	const target = `refs/heads/${ws.target}`;
	const tip = git("rev-parse", target);
	if (ws.branch === ws.target || git("for-each-ref", "--format=%(symref)", target)) throw new Error("unsafe landing target");
	git("--no-replace-objects", "merge-base", "--is-ancestor", commit, tip);
	return { target, tip };
}

function deleteLandedBranch(ws: Workspace, commit: string) {
	const git = checkout(ws.repo);
	const ref = `refs/heads/${ws.branch}`;
	const { target, tip } = landed(ws, commit);
	if (git("for-each-ref", "--format=%(worktreepath)%(symref)", ref)) throw new Error("branch in use or symbolic");
	execFileSync("git", ["update-ref", "--no-deref", "--stdin"], { cwd: ws.repo, timeout: 10_000, stdio: "pipe",
		input: `verify ${target} ${tip}\ndelete ${ref} ${commit}\n` });
}

function reason(error: unknown, cwd: string) {
	return String(error).replace("Error: ", "").replace(`${cwd}: `, "").split("\n")[0].slice(0, 120);
}

export async function cleanup(store: BacklogStore, original: BacklogItem, ws: Workspace, mode: ReturnType<typeof deliveryMode>) {
	await withRepoLock(ws.repo, () => mutateTask(store, original.id, async item => {
		const data = item.bakery;
		if (item.status !== "done" || data?.deliveries?.length !== (original.bakery?.deliveries?.length ?? 0) + 1) return;
		const delivery = data.deliveries.at(-1)!;
		if (delivery.cleanup || data.pausedAt || data.wait || data.landing) return;
		const pooled = ws.physical !== ws.cwd;
		const { branch, repo } = delivery;
		const findings = mode === "findings";
		const commit = findings ? ws.base : delivery.commit;
		if (!commit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || repo !== original.repos[0] || item.repos.length !== 1 || item.repos[0] !== repo ||
			data.branch !== ws.branch || data.sessions?.at(-1) !== ws.session || data.base !== ws.base ||
			(findings ? !pooled || delivery.commit || branch : branch !== (mode === "local" ? ws.target : ws.branch))) {
			delivery.cleanup = "skipped: no matching delivery";
			return;
		}
		const action = pooled ? releaseLocked : removeLocked;
		const result = pooled ? "released worktree" : "removed worktree";
		try {
			if (mode === "local") landed(ws, commit);
			const tree = { path: ws.physical, managed: ws.managed, branch: ws.branch, head: commit, locked: false };
			await provisioningSignal.run(AbortSignal.timeout(30_000), () => action(ws.repo, tree, [store.dir, getAgentDir()]));
			delivery.cleanup = `${result}; kept branch`;
			if (mode === "local") {
				deleteLandedBranch(ws, commit);
				// Reopened items need a fresh workspace baseline.
				delete data.branch;
				delete data.base;
				delivery.cleanup = `${result} and local branch`;
			}
		} catch (error) {
			delivery.cleanup = `${delivery.cleanup ?? "skipped"}: ${reason(error, ws.physical)}`;
		}
	}));
}
