import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { expandHome } from "../exts/backlog/repo.ts";
import { type BacklogItem, backlogDir, type BacklogStore } from "../exts/backlog/store.ts";
import { mutateTask } from "../exts/backlog/task.ts";
import { withRepoLock } from "../exts/bakery/local.ts";
import { delegationStart } from "../exts/bakery/start.ts";
import { dirty, provision, provisioningSignal, repository } from "../exts/worktrees/git.ts";
import { assigned } from "./model.ts";
import { defaultBranchInfo } from "./policy.ts";

const run = promisify(execFile);

export function workspace(store: BacklogStore, item: BacklogItem, signal: AbortSignal) {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
	return provisioningSignal.run(deadline, () => prepare(store, item, deadline));
}

async function prepare(store: BacklogStore, item: BacklogItem, signal: AbortSignal) {
	signal.throwIfAborted();
	if (item.repos.length !== 1 || !isAbsolute(expandHome(item.repos[0]))) throw new Error("Expected a single local repository");
	if (store.dir !== backlogDir()) throw new Error("Worker backlog path mismatch");
	const repo = await realpath(expandHome(item.repos[0]));
	const state = item.bakery;
	const checkFresh = (latest: BacklogItem) => {
		signal.throwIfAborted();
		if (!assigned(latest) || latest.repos.length !== 1 || latest.repos[0] !== item.repos[0] ||
			latest.parent !== item.parent || latest.bakery?.branch) throw new Error("Assignment changed during provisioning");
	};
	let start = state?.start;
	if (!state?.branch && item.parent && !start) {
		// Persist a legacy child's decision even if checkout fails or is interrupted.
		start = await mutateTask(store, item.id, (latest, snapshot) => {
			checkFresh(latest);
			return (latest.bakery ??= {}).start ??= delegationStart(latest, snapshot);
		});
	}
	const captured = !state?.branch && start !== "default" ? start : undefined;
	const { branch: target, trackingRef } = await defaultBranchInfo(repo, signal);
	const local = `refs/heads/${target}`;
	const refs = (await run("git", ["for-each-ref", "--format=%(refname)", local], { cwd: repo, signal })).stdout.split("\n");
	const { info, cwd, managed } = await withRepoLock(repo, async () => {
		const info = await repository(repo);
		if (info.root !== repo) throw new Error(`Expected primary checkout at ${repo}`);
		const base = captured ?? state?.base ?? (refs.includes(local) ? local : trackingRef ?? local);
		return { info, ...await provision(info, `#${item.id}`, base) };
	}, signal);
	const git = async (...args: string[]) => (await run("git", args, { cwd, signal })).stdout.trim();
	const branch = `bakery-${item.id}`;
	const current = await git("branch", "--show-current");
	const head = await git("rev-parse", "HEAD");
	if (captured && head !== captured) throw new Error(`Expected delegated commit ${captured} at ${cwd}`);
	const exists = await git("branch", "--list", branch, "--format=%(refname)");
	if (!state?.branch) {
		if (current || exists || await dirty(cwd)) throw new Error(`Expected a clean detached checkout and unused ${branch} at ${cwd}`);
		// Record intent before switching so a restart can reconcile either side of the Git operation.
		await mutateTask(store, item.id, latest => {
			checkFresh(latest);
			if (latest.bakery?.start !== start) throw new Error("Delegation changed during provisioning");
			Object.assign(latest.bakery ??= {}, { branch, base: head });
			delete latest.bakery.start;
		});
	} else if (state.branch !== branch || !state.base) throw new Error(`Unexpected recorded branch for ${item.id}`);
	if (!current && !exists && (!state?.branch || !state.sessions?.length) && (!state?.base || state.base === head)) {
		await git("switch", "--no-track", "-c", branch);
	} else if (!current && exists && state?.branch && info.trees.some(tree => tree.path === cwd)) {
		// Git detaches HEAD while replaying the task branch, including at conflicts.
		const admin = await git("rev-parse", "--absolute-git-dir");
		const name = await readFile(join(admin, "rebase-merge/head-name"), "utf8").catch(() => "");
		if (name.trim() !== `refs/heads/${branch}`) throw new Error(`Expected ${branch} in ${cwd}`);
	} else if (!current && exists && !info.trees.some(tree => tree.path === cwd)) {
		await git("switch", "--no-guess", branch);
	} else if (current !== branch) throw new Error(`Expected ${branch} in ${cwd}`);
	await git("merge-base", "--is-ancestor", state?.base ?? head, `refs/heads/${branch}`);
	const previous = state?.sessions?.at(-1);
	const dir = join(getAgentDir(), "bakery", "sessions");
	const sessionFile = previous && SessionManager.findById(cwd, previous, dir);
	const session = previous && sessionFile ? previous : randomUUID();
	return { repo, cwd, managed, session, sessionFile, branch, target, base: state?.base ?? head };
}
