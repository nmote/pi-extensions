import { execFileSync } from "node:child_process";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { BacklogItem, BacklogStore } from "../exts/backlog/store.ts";
import { mutateTask } from "../exts/backlog/task.ts";
import { checkout, handoffCommit, handoffFormat, withRepoLock } from "../exts/bakery/local.ts";
import { branchParent } from "../exts/bakery/start.ts";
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

function deleteBranch(ws: Workspace, commit: string, mode: ReturnType<typeof deliveryMode>) {
	const git = checkout(ws.repo);
	const ref = `refs/heads/${ws.branch}`;
	if (ws.branch === ws.target) throw new Error("task branch is the default branch");
	let verify = "";
	if (mode === "local") {
		const { target, tip } = landed(ws, commit);
		verify = `verify ${target} ${tip}\n`;
	} else if (mode === "branch") {
		const pin = `refs/bakery/handoffs/${commit}`;
		if (handoffCommit(git("--no-replace-objects", "for-each-ref", handoffFormat, pin)) !== commit) {
			throw new Error("missing or invalid handoff ref");
		}
		verify = `verify ${pin} ${commit}\n`;
	}
	if (git("for-each-ref", "--format=%(worktreepath)%(symref)", ref)) throw new Error("branch in use or symbolic");
	execFileSync("git", ["update-ref", "--no-deref", "--stdin"], { cwd: ws.repo, timeout: 10_000, stdio: "pipe",
		input: `${verify}delete ${ref} ${commit}\n` });
}

function reason(error: unknown, cwd: string) {
	const detail = error instanceof Error && "stderr" in error ? String(error.stderr ?? "").trim() : "";
	return (detail || String(error)).replace("Error: ", "").replace(`${cwd}: `, "").split("\n")[0].slice(0, 120);
}

export async function cleanup(store: BacklogStore, original: BacklogItem, ws: Workspace, mode: ReturnType<typeof deliveryMode>) {
	await withRepoLock(ws.repo, () => mutateTask(store, original.id, async (item, snapshot) => {
		const data = item.bakery;
		if (item.status !== "done" || data?.followUp || !data?.deliveries?.length ||
			(data.deliveries.length === original.bakery?.deliveries?.length && data.completions?.length === original.bakery?.completions?.length)) return;
		const delivery = data.deliveries.at(-1)!;
		if (delivery.cleanup || data.pausedAt || data.wait || data.landing) return;
		const pooled = ws.physical !== ws.cwd;
		const { branch, repo } = delivery;
		const findings = mode === "findings";
		const commit = findings ? ws.base : delivery.commit;
		if (!commit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || repo !== original.repos[0] || item.repos[0] !== repo ||
			ws.branch !== `bakery-${item.id}` || data.branch !== ws.branch || data.sessions?.at(-1) !== ws.session || data.base !== ws.base ||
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
			const child = item.parent === original.parent && branchParent(snapshot, item);
			if (mode === "branch" && !child) throw new Error("missing or changed Bakery parent");
			if (mode === "local" || mode === "branch" || (findings && child)) {
				deleteBranch(ws, commit, mode);
				if (mode === "branch") data.start = commit;
				delete data.branch;
				delete data.base;
				delivery.cleanup = `${result} and ${mode === "local" ? "local" : "child"} branch`;
			}
		} catch (error) {
			delivery.cleanup = `${delivery.cleanup ?? "skipped"}: ${reason(error, ws.physical)}`;
		}
	}));
}
