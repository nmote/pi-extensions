import { execFileSync } from "node:child_process";
import { readdirSync, readlinkSync, statSync } from "node:fs";
import { sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { BacklogItem, BacklogStore } from "../exts/backlog/store.ts";
import { mutateTask } from "../exts/backlog/task.ts";
import { checkout, withRepoLock } from "../exts/bakery/local.ts";
import { provisioningSignal, reflog, remove } from "../exts/worktrees/git.ts";
import type { deliveryMode } from "./model.ts";
import type { workspace } from "./workspace.ts";

type Workspace = Awaited<ReturnType<typeof workspace>>;

function inUse(path: string) {
	const inside = (cwd: string) => cwd === path || cwd.startsWith(path + sep);
	if (process.platform === "darwin") {
		const output = execFileSync("lsof", ["-nP", "-a", "-u", String(process.getuid!()), "-d", "cwd", "-F0pn"],
			{ encoding: "utf8", timeout: 10_000 });
		if (!output.includes(`p${process.pid}\0`)) throw new Error("cannot verify active checkouts");
		return output.split("\0").some(field => field.startsWith("n") && inside(field.slice(1)));
	}
	return readdirSync("/proc").some(pid => {
		if (!/^\d+$/.test(pid)) return false;
		try {
			return statSync(`/proc/${pid}`).uid === process.getuid!() && inside(readlinkSync(`/proc/${pid}/cwd`));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return false;
		}
	});
}

// Only excuse commits created on this task branch during this run. A reset,
// missing history or unfamiliar transition makes the entire exception unsafe.
async function rewrites(ws: Workspace, commit: string) {
	const allowed = new Set<string>();
	if (!ws.history) return allowed;
	const ref = `refs/heads/${ws.branch}`;
	const log = await reflog(ws.cwd, ref);
	const start = ws.history.length;
	if (log.at(-1)?.head !== commit || JSON.stringify(log.slice(0, start)) !== JSON.stringify(ws.history)) return allowed;
	const created = new Set<string>();
	let previous = ws.history.at(-1)!.head;
	for (const { old, head, action } of log.slice(start)) {
		if (old !== previous) return new Set<string>();
		if (action.startsWith(`rebase (finish): ${ref} onto `)) {
			// A rebase can also drop work. Require patch-equivalent replacements.
			if (checkout(ws.cwd)("--no-replace-objects", "rev-list", "--cherry-pick", "--right-only", `${head}...${old}`)) return new Set<string>();
			for (const hash of created) allowed.add(hash);
			created.clear();
		} else if (action.startsWith("commit (amend): ")) {
			if (created.has(old)) allowed.add(old);
		} else if (!action.startsWith("commit: ")) return new Set<string>();
		created.add(head);
		previous = head;
	}
	return allowed;
}

function landed(ws: Workspace, commit: string) {
	const git = checkout(ws.repo);
	const target = `refs/heads/${ws.target}`;
	const tip = git("rev-parse", target);
	if (ws.branch === ws.target || git("for-each-ref", "--format=%(symref)", target)) throw new Error("unsafe landing target");
	git("--no-replace-objects", "merge-base", "--is-ancestor", commit, tip);
	return { target, tip };
}

async function deleteLandedBranch(ws: Workspace, commit: string, superseded: Set<string>) {
	const git = checkout(ws.repo);
	const ref = `refs/heads/${ws.branch}`;
	const { target, tip } = landed(ws, commit);
	if (git("for-each-ref", "--format=%(worktreepath)%(symref)", ref)) throw new Error("branch in use or symbolic");
	const heads = (await reflog(ws.repo, ref)).flatMap(e => [e.old, e.head]).filter(hash => !/^0+$/.test(hash));
	if (git("--no-replace-objects", "rev-list", commit, ...new Set(heads), "--not", `--exclude=${ws.branch}`, "--branches").split("\n")
		.some(hash => hash && !superseded.has(hash))) throw new Error("branch has unpreserved history");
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
		if (delivery.cleanup) return;
		const { commit, branch, repo } = delivery;
		if (!commit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || repo !== original.repos[0] || item.repos.length !== 1 || item.repos[0] !== repo ||
			data.branch !== ws.branch || data.sessions?.at(-1) !== ws.session || data.base !== ws.base ||
			branch !== (mode === "local" ? ws.target : ws.branch)) {
			delivery.cleanup = "skipped: no matching code delivery";
			return;
		}
		let removed = false;
		try {
			if (mode === "local") landed(ws, commit);
			if (inUse(ws.cwd)) throw new Error("worktree in use");
			const superseded = await rewrites(ws, commit);
			const tree = { path: ws.cwd, managed: ws.managed, branch: ws.branch, head: commit, locked: false };
			await provisioningSignal.run(AbortSignal.timeout(30_000), () => remove(ws.repo, tree, [store.dir, getAgentDir()], superseded));
			removed = true;
			delivery.cleanup = "removed worktree; kept branch";
			if (mode === "local") {
				await deleteLandedBranch(ws, commit, superseded);
				// Reopened items need a fresh workspace baseline.
				delete data.branch;
				delete data.base;
				delivery.cleanup = "removed worktree and local branch";
			}
		} catch (error) {
			delivery.cleanup = `${removed ? "removed worktree; kept branch" : "skipped"}: ${reason(error, ws.cwd)}`;
		}
	}));
}
