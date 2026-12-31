import { execFile, execFileSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, unlinkSync } from "node:fs";
import { mkdir, realpath, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { policy } from "../../bakery/policy.ts";
import type { BacklogItem } from "../backlog/store.ts";

// Workers run in separate processes. Always acquire this before the backlog lock;
// never steal it from a stalled Git operation.
export async function withRepoLock<T>(root: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	const lock = join(await realpath(root), ".git", "bakery.lock");
	const deadline = Date.now() + 60_000;
	for (;;) {
		signal?.throwIfAborted();
		try {
			await mkdir(lock);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (Date.now() >= deadline) throw new Error(`Repository locked: ${lock}. Check for a surviving worker before removing it.`);
			await delay(50, undefined, { signal });
		}
	}
	try {
		signal?.throwIfAborted();
		return await fn();
	} finally {
		await rmdir(lock);
	}
}

export function checkout(cwd: string) {
	return (...args: string[]) => execFileSync("git", ["--no-optional-locks", ...args], {
		cwd, encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
	}).replace(/\n$/, "");
}

export const handoffFormat = "--format=%(objecttype) %(objectname) %(symref) %(refname)";

export function handoffCommit(record: string) {
	const [type, oid, symref, ref] = record.split(" ");
	if (type === "commit" && symref === "" && ref === `refs/bakery/handoffs/${oid}`) return oid;
}

export function pin(cwd: string, kind: "handoffs" | "starts", commit: string) {
	const git = checkout(cwd);
	const ref = `refs/bakery/${kind}/${commit}`;
	if (!git("for-each-ref", "--format=%(refname)", ref)) git("update-ref", "--no-deref", ref, commit, "");
	if (git("for-each-ref", "--format=%(objectname)%(symref)", ref) !== commit) throw new Error(`Unexpected Bakery ref ${ref}`);
}

type Landing = NonNullable<BacklogItem["bakery"]>["landing"];

function cleanPrimary(root: string, target: string, commit: string, intent: Landing) {
	const git = checkout(root);
	if (git("symbolic-ref", "HEAD") !== `refs/heads/${target}`) throw new Error(`Expected primary checkout on ${target}`);
	const tip = git("rev-parse", "HEAD");
	if (/(?:^|\0)[a-zS] /.test(git("ls-files", "-vz"))) throw new Error("Primary checkout has unchecked files");
	const staged = !!git("status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none");
	// A crash after read-tree but before ref commit leaves exactly the candidate staged.
	if (staged && (intent?.target !== target || intent.tip !== tip || intent.commit !== commit ||
		git("ls-files", "--others", "--exclude-standard") || git("diff", "--name-only", "--ignore-submodules=none") ||
		git("diff", "--cached", "--name-only", "--ignore-submodules=none", commit))) throw new Error("Primary checkout is dirty");
	for (const name of ["rebase-apply", "rebase-merge", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_START", "sequencer"]) {
		if (existsSync(join(root, ".git", name))) throw new Error(`Primary checkout busy: ${name}`);
	}
	return { tip, staged };
}

// Both rebase and read-tree can silently overwrite ignored files.
export function checkAdditions(cwd: string, before: string, after: string) {
	const added = checkout(cwd)("diff", "--no-renames", "--diff-filter=A", "--name-only", "-z", before, after);
	for (const path of added.split("\0")) {
		if (!path) continue;
		let dir = cwd;
		for (const part of path.split("/")) {
			dir = join(dir, part);
			const stat = lstatSync(dir, { throwIfNoEntry: false });
			if (!stat) break;
			if (!stat.isDirectory() || dir === join(cwd, path)) {
				// Allow a tracked file/directory replacement only without untracked contents (including ignored files).
				const git = checkout(cwd);
				const name = dir.slice(cwd.length + 1);
				if (!git("--literal-pathspecs", "ls-files", "--", name) || git("--literal-pathspecs", "ls-files", "--others", "--", name)) {
					throw new Error(`Refusing to overwrite ${dir}`);
				}
				break;
			}
		}
	}
}

// Prepare locks the named branch and its attached HEAD. Never merge into an ambient HEAD.
async function fastForward(root: string, intent: NonNullable<Landing>) {
	const { target, tip, commit } = intent;
	const transaction = promisify(execFile)("git", ["update-ref", "-m", "Bakery fast-forward", "--stdin"], { cwd: root, timeout: 30_000 });
	const { stdin, stdout } = transaction.child;
	const outcome = transaction.catch((error: Error) => error);
	stdin!.on("error", () => {}); // A rejected transaction can close the pipe early.
	const responses = createInterface({ input: stdout! });
	const lock = join(root, ".git/index.lock");
	let fd: number | undefined;
	let prepared = false;
	try {
		stdin!.write(`start\nupdate refs/heads/${target} ${commit} ${tip}\nprepare\n`);
		for await (const line of responses) {
			if (line !== "prepare: ok") continue;
			const current = cleanPrimary(root, target, commit, intent);
			if (current.tip !== tip || policy(root) !== "local") throw new Error("Landing authority changed");
			if (!current.staged) {
				checkAdditions(root, tip, commit);
				checkout(root)("read-tree", "-u", "-m", tip, commit);
			}
			// Keep the candidate index stable through ref commit, including recovery after read-tree.
			fd = openSync(lock, "wx");
			if (!cleanPrimary(root, target, commit, intent).staged) throw new Error("Index changed during fast-forward");
			prepared = true;
			break;
		}
	} finally {
		stdin!.end(prepared ? "commit\n" : "abort\n");
		const result = await outcome;
		if (fd !== undefined) {
			closeSync(fd);
			unlinkSync(lock);
		}
		if (result instanceof Error) throw result;
	}
	if (!prepared) throw new Error("Git did not prepare the fast-forward");
}

export function landedCheckpoint(item: BacklogItem, target: string) {
	const last = item.bakery?.checkpoints?.at(-1);
	const delivery = item.bakery?.deliveries?.at(-1);
	if (item.status === "in_review" && delivery?.branch === target && delivery.repo === item.repos[0] && (!last || delivery.at >= last.at)) return delivery.commit;
	if (last?.recipient === "local" && last.repo === item.repos[0] && last.branch === target && last.accepted === last.commit) return last.commit;
}

/** Persist the exact candidate before touching the primary checkout. A retry may find it already landed. */
export async function land(item: BacklogItem, root: string, cwd: string, target: string, commit: string,
	intent: Pick<NonNullable<Landing>, "checkpoint" | "deliver" | "evidence">, prepared?: string) {
	const git = checkout(root);
	const data = item.bakery!;
	if (data.landing && (data.landing.target !== target || data.landing.commit !== commit || !!data.landing.checkpoint !== !!intent.checkpoint || !!data.landing.deliver !== !!intent.deliver)) {
		throw new Error(`Recover the interrupted ${data.landing.checkpoint ? "checkpoint" : data.landing.deliver ? "deliver" : "finish"} of ${data.landing.commit} on ${data.landing.target} first`);
	}
	const { tip } = cleanPrimary(root, target, commit, data.landing);
	const ref = `refs/heads/${target}`;
	const last = landedCheckpoint(item, target);
	git("merge-base", "--is-ancestor", last ?? data.base!, tip);
	const common = git("merge-base", tip, commit);
	if (common === commit) {
		if (last !== commit && !data.landing) throw new Error("No new task changes to land");
	} else if (common !== tip) {
		// A clean primary advanced without the prepared candidate. Rebase invalidates it.
		delete data.landing;
		return { rebase: async (signal?: AbortSignal) => {
			const task = checkout(cwd);
			if (task("symbolic-ref", "HEAD") !== `refs/heads/${data.branch}` || task("rev-parse", "HEAD") !== commit ||
				policy(root) !== "local") throw new Error("Task or policy changed before rebase");
			checkAdditions(cwd, commit, tip);
			await promisify(execFile)("git", ["rebase", "--merge", "--no-update-refs", "--no-autostash", tip], { cwd, signal });
		} };
	} else if (!prepared) {
		if (git("ls-tree", commit, "--", ".worktrees")) throw new Error("Refusing to land tracked .worktrees");
		if (!git("diff", "--name-only", tip, commit)) throw new Error("No changes to land");
		data.landing = { target, tip, commit, ...intent };
		return { prepare: tip };
	} else {
		if (prepared !== tip || data.landing?.commit !== commit || data.landing.tip !== tip || data.landing.target !== target ||
			policy(root) !== "local") throw new Error("Landing candidate or authority changed; retry delivery");
		await fastForward(root, data.landing);
	}
	cleanPrimary(root, target, commit, undefined);
	git("merge-base", "--is-ancestor", commit, ref);
	delete data.landing;
}
