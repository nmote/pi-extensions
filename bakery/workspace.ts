import { randomUUID } from "node:crypto";
import { readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { pendingPolicy, provisioned } from "../exts/backlog/pr-policy.ts";
import { expandHome } from "../exts/backlog/repo.ts";
import { assertAvailable, type BacklogItem, backlogDir, type BacklogStore, type StoreSnapshot } from "../exts/backlog/store.ts";
import { mutateTask } from "../exts/backlog/task.ts";
import { assertStoreAvailable } from "../exts/bakery/availability.ts";
import { withRepoLock } from "../exts/bakery/local.ts";
import { delegationStart } from "../exts/bakery/start.ts";
import { dirty, git as runGit, pendingOperation, provisionLocked, provisioningSignal, repository } from "../exts/worktrees/git.ts";
import { assigned, type deliveryMode } from "./model.ts";
import { defaultBranchInfo } from "./policy.ts";

export function workspace(store: BacklogStore, item: BacklogItem, signal: AbortSignal, delivery?: ReturnType<typeof deliveryMode>) {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
	return provisioningSignal.run(deadline, () => prepare(store, item, deadline, delivery));
}

async function prepare(store: BacklogStore, item: BacklogItem, signal: AbortSignal, delivery?: ReturnType<typeof deliveryMode>) {
	signal.throwIfAborted();
	if (!isAbsolute(expandHome(item.repos[0]))) throw new Error("Expected a local home repository");
	if (store.dir !== backlogDir()) throw new Error("Worker backlog path mismatch");
	const repo = await realpath(expandHome(item.repos[0]));
	const state = item.bakery;
	const checkFresh = (latest: BacklogItem, snapshot: StoreSnapshot) => {
		signal.throwIfAborted();
		assertAvailable(snapshot, latest.id);
		if (!assigned(latest) || latest.repos[0] !== item.repos[0] ||
			latest.parent !== item.parent || latest.bakery?.branch) throw new Error("Assignment changed during provisioning");
	};
	let start = state?.start;
	let captured: string | undefined;
	let release: (() => Promise<void>) | undefined;
	try {
		return await withRepoLock(repo, async () => {
			await assertStoreAvailable(store, item.id, signal);
			if (!state?.branch && item.parent && !start) {
				// Persist a legacy child's decision even if checkout fails or is interrupted.
				start = await mutateTask(store, item.id, (latest, snapshot) => {
					checkFresh(latest, snapshot);
					return (latest.bakery ??= {}).start ??= delegationStart(latest, snapshot);
				});
			}
			captured = !state?.branch && start !== "default" ? start : undefined;
			const { branch: target, trackingRef } = await defaultBranchInfo(repo, signal);
			const local = `refs/heads/${target}`;
			const branch = `bakery-${item.id}`;
			const task = `refs/heads/${branch}`;
			const refs = (await runGit(repo, "for-each-ref", "--format=%(refname)", local, task)).split("\n");
			if (state?.branch === branch && !refs.includes(task) && (delivery === "pr" || delivery === "branch")) {
				const point = state.checkpoints?.at(-1), final = state.deliveries?.at(-1);
				const last = point && (!final || point.at > final.at) ? point : final;
				if (last?.branch === branch && last.repo === item.repos[0] && last.commit && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(last.commit)) {
					captured = last.commit;
				}
			}
			const info = await repository(repo);
			if (info.root !== repo) throw new Error(`Expected primary checkout at ${repo}`);
			const name = `#${item.id}`;
			const base = state?.branch === branch && refs.includes(task) ? task :
				captured ?? state?.base ?? (refs.includes(local) ? local : trackingRef ?? local);
			const ws = await provisionLocked(info, name, base, { activate: true, protectedPaths: [store.dir, getAgentDir()] });
			release = ws.release;
			const baseline = await switchBranch(ws.physical, branch);
			const previous = state?.sessions?.at(-1);
			const dir = join(getAgentDir(), "bakery", "sessions");
			const sessionFile = previous && SessionManager.findById(ws.cwd, previous, dir);
			const session = previous && sessionFile ? previous : randomUUID();
			return { ...ws, repo, session, sessionFile, branch, target, base: baseline };
		}, signal);
	} catch (error) {
		await release?.();
		throw error;
	}

	async function switchBranch(cwd: string, branch: string) {
		const git = (...args: string[]) => runGit(cwd, ...args);
		const current = await git("branch", "--show-current");
		const head = await git("rev-parse", "HEAD");
		if (captured && head !== captured) throw new Error(`Expected delegated commit ${captured} at ${cwd}`);
		const exists = await git("branch", "--list", branch, "--format=%(refname)");
		if (!state?.branch) {
			if (current || exists || await dirty(cwd)) throw new Error(`Expected a clean detached checkout and unused ${branch} at ${cwd}`);
			// Record intent before switching so a restart can reconcile either side of the Git operation.
			await mutateTask(store, item.id, (latest, snapshot) => {
				checkFresh(latest, snapshot);
				if (latest.bakery?.start !== start) throw new Error("Delegation changed during provisioning");
				if (!provisioned(latest)) (latest.bakery ??= {}).policy = pendingPolicy(latest);
				Object.assign(latest.bakery ??= {}, { branch, base: head });
				delete latest.bakery.start;
			});
		} else if (state.branch !== branch || !state.base) throw new Error(`Unexpected recorded branch for ${item.id}`);
		if (!current && !exists && (captured || ((!state?.branch || !state.sessions?.length) && (!state?.base || state.base === head)))) {
			if (state?.branch && await dirty(cwd)) throw new Error(`Expected clean checkout at ${cwd}`);
			await git("switch", "--no-track", "-c", branch);
		} else if (!current && exists && state?.branch) {
			const admin = await git("rev-parse", "--absolute-git-dir");
			if (pendingOperation(await readdir(admin))) {
				// Git detaches HEAD while replaying the task branch, including at conflicts.
				const name = await readFile(join(admin, "rebase-merge/head-name"), "utf8").catch(() => "");
				if (name.trim() !== `refs/heads/${branch}`) throw new Error(`Expected ${branch} in ${cwd}`);
			} else {
				if (await dirty(cwd) || await git("rev-parse", `refs/heads/${branch}`) !== head) throw new Error(`Expected ${branch} in ${cwd}`);
				await git("switch", "--no-overwrite-ignore", "--no-guess", branch);
			}
		} else if (current !== branch) throw new Error(`Expected ${branch} in ${cwd}`);
		// PR restacks and squash merges can replace the entire baseline history.
		if (delivery !== "pr") await git("merge-base", "--is-ancestor", state?.base ?? head, `refs/heads/${branch}`);
		return state?.base ?? head;
	}
}
