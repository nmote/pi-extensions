import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { checkAdditions, handoffCommit, handoffFormat, withRepoLock } from "../bakery/local.ts";
import { inUse } from "./use.ts";
import { releaseEligibility } from "./eligibility.ts";
import { realPathOf } from "../auto-approve/realpath.ts";
import { repoLabel } from "../backlog/repo.ts";
import { assertAvailable, BacklogStore, backlogDir, isItemId } from "../backlog/store.ts";

const run = promisify(execFile);
export const provisioningSignal = new AsyncLocalStorage<AbortSignal>();
export async function git(cwd: string, ...args: string[]) {
	const signal = provisioningSignal.getStore();
	signal?.throwIfAborted();
	const command = run("git", args, { cwd, signal, maxBuffer: 64 * 1024 * 1024 });
	// Abort rejects execFile before Git has necessarily dropped its locks.
	const closed = new Promise<void>(done => command.child.once("close", () => done()));
	try { return (await command).stdout.replace(/\n$/, ""); }
	finally { await closed; }
}

export interface Worktree {
	path: string;
	head: string;
	branch?: string;
	locked: boolean;
	pool?: number;
	recent?: number;
	managed?: { name: string; token: string };
}

export interface Repository {
	root: string;
	current: string;
	trees: Worktree[];
}

const validName = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;
const marker = "pi-worktree";

async function ownership(root: string, tree: Worktree): Promise<Worktree["managed"]> {
	const { path } = tree;
	const [prefix, namespace, key, ...rest] = relative(root, path).split(sep);
	if (prefix !== ".worktrees" || rest.length || !key) return;
	if (namespace === "pool" && /^[1-9]\d*$/.test(key) && Number.isSafeInteger(Number(key))) tree.pool = Number(key);
	const name = tree.pool ? `pool/${key}` : namespace === "named" && validName.test(key) ? key : namespace === "backlog" && isItemId(key) ? `#${key}` : undefined;
	if (!name) return;
	try {
		if (await realpath(path) !== path || await git(path, "rev-parse", "--show-toplevel") !== path) return;
		const admin = await git(path, "rev-parse", "--absolute-git-dir");
		if (dirname(admin) !== join(root, ".git/worktrees") || await realpath(admin) !== admin ||
			await realpath(join(path, ".git")) !== join(path, ".git") ||
			resolve(admin, (await readFile(join(admin, "gitdir"), "utf8")).trimEnd()) !== join(path, ".git")) return;
		const file = join(admin, marker);
		const stat = await lstat(file);
		if (!stat.isFile() || stat.nlink !== 1) return;
		const token = await readFile(file, "utf8");
		if (token.startsWith(`${name}\n`) && /^[0-9a-f-]{36}$/.test(token.slice(name.length + 1))) {
			tree.recent = stat.mtimeMs;
			return { name, token };
		}
	} catch { /* Missing or inaccessible metadata never establishes ownership. */ }
}

async function exists(path: string) {
	try { await lstat(path); return true; }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return false;
	}
}

// Never infer availability from a partial or ambiguous scan.
async function claims(root: string, trees: Worktree[]) {
	const parent = join(root, ".worktrees/backlog");
	if (!await exists(parent)) return;
	if (await realpath(parent) !== parent) throw new Error(`Expected an ordinary directory: ${parent}`);
	for (const entry of await readdir(parent, { withFileTypes: true })) {
		if (!entry.isSymbolicLink()) continue;
		const link = join(parent, entry.name);
		const target = await readlink(link);
		const matches = trees.filter(tree => tree.pool && target === `../pool/${tree.pool}`);
		const tree = matches[0];
		if (!isItemId(entry.name) || matches.length !== 1 || tree.managed?.name !== `pool/${tree.pool}` ||
			trees.some(t => t.path === link) || await realpath(link) !== tree.path) throw new Error(`Invalid or duplicate worktree claim: ${link}`);
		tree.managed.name = `#${entry.name}`;
	}
}

export async function repository(cwd: string): Promise<Repository> {
	const current = await realpath(await git(cwd, "rev-parse", "--show-toplevel"));
	const records = (await git(current, "worktree", "list", "--porcelain", "-z")).split("\0\0").filter(Boolean);
	const trees: Worktree[] = records.map(record => {
		const [first, ...fields] = record.split("\0");
		const field = (key: string) => fields.find(f => f.startsWith(`${key} `))?.slice(key.length + 1);
		return { path: first.slice("worktree ".length), head: field("HEAD") ?? "", branch: field("branch")?.replace(/^refs\/heads\//, ""),
			locked: fields.includes("locked") || field("locked") !== undefined };
	});
	const root = trees[0].path;
	if (!trees.some(tree => tree.path === current) || await git(current, "rev-parse", "--path-format=absolute", "--git-common-dir") !== join(root, ".git")) {
		throw new Error("Expected a repository with a primary checkout and a shared .git directory");
	}
	await Promise.all(trees.map(async tree => { tree.managed = await ownership(root, tree); }));
	const slots = trees.filter(tree => tree.pool).map(tree => tree.path);
	if (new Set(slots).size !== slots.length) throw new Error("Duplicate pool worktree registration");
	await claims(root, trees);
	return { root, current, trees };
}

async function baseBranch(root: string) {
	const origin = await git(root, "for-each-ref", "--format=%(symref)", "refs/remotes/origin/HEAD");
	const refs = (await git(root, "for-each-ref", "--format=%(refname)", "refs/heads")).split("\n");
	if (origin) {
		const local = origin.replace(/^refs\/remotes\/origin\//, "refs/heads/");
		return refs.includes(local) ? local : origin;
	}
	const base = ["refs/heads/main", "refs/heads/master"].find(ref => refs.includes(ref));
	if (!base) throw new Error("No origin default branch, main or master");
	return base;
}

async function directory(path: string) {
	await mkdir(path, { recursive: true });
	if (await realpath(path) !== path) throw new Error(`Expected an ordinary directory: ${path}`);
}

async function exclude({ root, trees }: Repository) {
	const info = join(root, ".git/info");
	await directory(info);
	const file = await open(join(info, "exclude"), constants.O_CREAT | constants.O_APPEND | constants.O_RDWR | constants.O_NOFOLLOW);
	try {
		const text = await file.readFile("utf8");
		if (!text.split(/\r?\n/).includes("/.worktrees/")) {
			const registered = new Set(trees.map(tree => relative(root, tree.path) + "/"));
			const untracked = await git(root, "ls-files", "--others", "--exclude-standard", "-z", "--", ".worktrees");
			if (untracked.split("\0").some(path => path && !registered.has(path))) {
				throw new Error("Refusing to hide unrelated untracked files in .worktrees");
			}
			await file.appendFile(`${text && !text.endsWith("\n") ? "\n" : ""}/.worktrees/\n`);
		}
	} finally { await file.close(); }
}

interface Options {
	fresh?: boolean;
	activate?: boolean;
	protectedPaths?: string[];
}

export function provision(repo: Repository, name: string, startRef?: string, options?: Options) {
	return withRepoLock(repo.root, async () => provisionLocked(await repository(repo.current), name, startRef, options), provisioningSignal.getStore());
}

export async function provisionLocked(repo: Repository, name: string, startRef?: string, options: Options = {}) {
	const store = new BacklogStore(backlogDir());
	if (!name.startsWith("#")) return provisionLockedStore(repo, name, startRef, options, store);
	return store.withLock(locked => provisionLockedStore(repo, name, startRef, options, locked), provisioningSignal.getStore());
}

async function provisionLockedStore(repo: Repository, name: string, startRef: string | undefined, options: Options, store: BacklogStore) {
	const backlog = name.startsWith("#");
	const key = backlog ? name.slice(1) : name;
	if (backlog) {
		if (!isItemId(key)) throw new Error(`Invalid backlog ID: ${name}`);
		const snapshot = await store.load(new Set([key]));
		assertAvailable(snapshot, key);
		const { items, errors } = snapshot;
		const item = items.get(key)?.item;
		if (!item) throw new Error(errors.get(key) ?? `Unknown backlog item: ${name}`);
		if (!item.repos.includes(repoLabel(repo.root, repo.root))) throw new Error(`${name} does not belong to this repository`);
	} else if (!validName.test(key)) throw new Error("Use a simple worktree name or # followed by a backlog ID");
	const parent = join(repo.root, ".worktrees", backlog ? "backlog" : "named");
	const cwd = join(parent, key);
	let poolGrowth: string | undefined;
	const destination = async (physical: string, managed: NonNullable<Worktree["managed"]>) => ({
		cwd, physical, backlogId: backlog ? key : undefined, managed, poolGrowth,
		release: options.activate ? await register(physical) : undefined,
	});
	const existing = repo.trees.find(t => t.path === cwd || t.managed?.name === name);
	if (existing) {
		if (existing.managed?.name !== name) throw new Error(`Not a managed worktree: ${cwd}`);
		if (options.fresh) throw new Error(`Already claimed: ${cwd}`);
		await verify(repo.current, existing);
		return destination(existing.path, existing.managed);
	}
	if (await exists(cwd)) throw new Error(`Not a managed worktree: ${cwd}`);
	const base = startRef ?? (backlog ? await baseBranch(repo.root) : "HEAD");
	if (await git(repo.root, "ls-files", "--", ".worktrees")) throw new Error(".worktrees contains tracked files");
	await directory(dirname(parent));
	await directory(parent);
	await exclude(repo);
	if (!backlog) return destination(cwd, await create(repo, cwd, name, base));
	const pool = join(repo.root, ".worktrees/pool");
	await directory(pool);
	const head = await git(repo.root, "rev-parse", "--verify", "--end-of-options", `${base}^{commit}`);
	const protectedPaths = [getAgentDir(), backlogDir(), ...(options.protectedPaths ?? [])];
	repo = await releaseFinished(repo, protectedPaths, store);
	const skipped = new Map<string, number>();
	let slot = options.fresh ? undefined : await reuse(repo, head, protectedPaths, reason => {
		skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
	});
	if (!slot) {
		let n = 1;
		while (repo.trees.some(t => t.pool === n) || await exists(join(pool, String(n)))) n++;
		const path = join(pool, String(n));
		slot = { path, managed: await create(repo, path, `pool/${n}`, head), pool: n };
		if (skipped.size) {
			const reasons = Array.from(skipped, ([reason, count]) => `${count} ${reason}`).join(", ");
			poolGrowth = `Created pool/${n}; skipped: ${reasons}`;
		}
	}
	await verify(repo.current, { ...slot, head, locked: false });
	provisioningSignal.getStore()?.throwIfAborted();
	await symlink(`../pool/${slot.pool}`, cwd);
	const claimed = await verify(repo.current, { ...slot, head, locked: false, managed: { name, token: slot.managed.token } });
	return destination(slot.path, claimed.managed!);
}

async function create(repo: Repository, path: string, name: string, base: string) {
	// Git would also accept someone else's empty directory.
	await mkdir(path);
	try {
		await git(repo.current, "worktree", "add", "--detach", path, base);
	} catch (error) {
		await rmdir(path).catch(() => {}); // Never recursively remove a partial checkout.
		throw error;
	}
	const admin = await git(path, "rev-parse", "--absolute-git-dir");
	const token = `${name}\n${randomUUID()}`;
	await writeFile(join(admin, marker), token, { flag: "wx" });
	return { name, token };
}

export async function checkedPath(repo: Repository, tree: Worktree) {
	const path = tree.path;
	if (await realpath(path) !== path || await git(path, "rev-parse", "--show-toplevel") !== path ||
		await git(path, "rev-parse", "--path-format=absolute", "--git-common-dir") !== join(repo.root, ".git")) {
		throw new Error(`Worktree is unavailable: ${path}`);
	}
	return path;
}

export async function dirty(path: string) {
	return !!await git(path, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none");
}

// Switching Pi sessions changes the logical checkout, not the process cwd.
export async function markActive(cwd: string) {
	const common = await git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
	const root = dirname(common);
	if (common !== join(root, ".git")) throw new Error(`Expected a shared .git directory: ${cwd}`);
	return withRepoLock(root, async () => {
		const repo = await repository(cwd);
		if (repo.root !== root) throw new Error(`Repository changed: ${cwd}`);
		const tree = repo.trees.find(t => t.path === repo.current)!;
		if ((tree.pool || /\/\.worktrees\/backlog\/[^/]+$/.test(cwd)) &&
			(!tree.managed?.name.startsWith("#") || cwd !== join(root, ".worktrees/backlog", tree.managed.name.slice(1)))) {
			throw new Error("Open a pooled worktree with /wt #ID");
		}
		if (tree.managed) return register(tree.path);
	});
}

async function register(cwd: string) {
	const file = join(await git(cwd, "rev-parse", "--absolute-git-dir"), `pi-active-${process.pid}-${randomUUID()}`);
	await writeFile(file, "", { flag: "wx" });
	return () => unlink(file);
}

function active(file: string) {
	const match = /^pi-active-(\d+)-/.exec(file);
	if (!match) return false;
	try { process.kill(Number(match[1]), 0); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export function pendingOperation(files: string[]) {
	const operations = ["rebase-apply", "rebase-merge", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_START", "sequencer", "index.lock", "HEAD.lock"];
	return files.some(file => operations.includes(file));
}

export async function safety(repo: Repository, tree: Worktree, protectedPaths: string[]) {
	const path = tree.path;
	if (!tree.managed || path === repo.root) return { blocked: "not managed" };
	if (path === repo.current || process.cwd() === path || process.cwd().startsWith(path + sep)) return { blocked: "in use by Pi" };
	if (tree.locked) return { blocked: "locked" };
	if (tree.pool && tree.branch && !tree.managed.name.startsWith("#")) return { blocked: "unclaimed slot on a branch" };
	if (repo.trees.some(t => t.path.startsWith(path + sep))) return { blocked: "contains another worktree" };
	for (const dir of protectedPaths) {
		const resolved = realPathOf(dir);
		if (!resolved || resolved === path || resolved.startsWith(path + sep)) return { blocked: "Pi data at risk" };
	}
	try {
		await checkedPath(repo, tree);
		if (await dirty(path)) return { blocked: "uncommitted changes" };
		if (/(?:^|\0)[a-zS] /.test(await git(path, "ls-files", "-vz"))) return { blocked: "unchecked files" };
		const admin = await git(path, "rev-parse", "--absolute-git-dir");
		const files = await readdir(admin);
		if (files.some(active)) return { blocked: "in use by Pi" };
		if (inUse(path)) return { blocked: "worktree in use" };
		if (pendingOperation(files)) return { blocked: "Git operation in progress" };
		// Even without --directory, Git collapses nested repositories to a trailing slash.
		if ((await git(path, "ls-files", "--others", "--ignored", "--exclude-standard", "-z")).includes("/\0")) {
			return { blocked: "contains an ignored repository" };
		}
		const base = await baseBranch(repo.root).catch(() => undefined);
		const merged = base && !await git(path, "--no-replace-objects", "rev-list", "-1", `${base}..HEAD`);
		if (await git(path, "for-each-ref", "--format=%(refname)", "refs/worktree/", "refs/rewritten/", "refs/bisect/")) {
			return { blocked: "worktree-specific refs" };
		}
		const orphan = await git(path, "--no-replace-objects", "rev-list", "-1", "HEAD", "--not", "--branches");
		if (orphan) {
			const pins = await git(path, "--no-replace-objects", "for-each-ref", "--contains=HEAD", handoffFormat, "refs/bakery/handoffs/");
			if (!pins.split("\n").some(handoffCommit)) {
				return { blocked: `no local branch or verified handoff contains commit ${orphan.slice(0, 8)}`, summary: "unprotected HEAD" };
			}
		}
		return { status: merged ? "merged" : tree.branch ? "branch preserved" : "detached, HEAD preserved" };
	} catch { return { blocked: "cannot verify safety" }; }
}

function matching(repo: Repository, selected: Worktree) {
	const tree = repo.trees.find(t => t.path === selected.path);
	if (!tree?.managed || tree.managed.token !== selected.managed?.token || tree.managed.name !== selected.managed.name ||
		tree.head !== selected.head || tree.branch !== selected.branch || tree.locked !== selected.locked) {
		throw new Error(`Worktree changed: ${selected.path}`);
	}
	return tree;
}

async function verify(cwd: string, selected: Worktree) {
	return matching(await repository(cwd), selected);
}

async function checked(cwd: string, selected: Worktree, protectedPaths: string[]) {
	const repo = await repository(cwd);
	const tree = matching(repo, selected);
	const { blocked } = await safety(repo, tree, protectedPaths);
	if (blocked) throw new Error(`${tree.path}: ${blocked}`);
	await verify(cwd, tree);
	return { repo, tree };
}

export async function removeLocked(cwd: string, selected: Worktree, protectedPaths: string[]) {
	const { repo, tree } = await checked(cwd, selected, protectedPaths);
	if (tree.pool && tree.managed!.name.startsWith("#")) throw new Error("Release the claim before eviction");
	await git(repo.root, "worktree", "remove", tree.path);
}

export async function releaseLocked(cwd: string, selected: Worktree, protectedPaths: string[]) {
	const { repo, tree } = await checked(cwd, selected, protectedPaths);
	if (!tree.pool || !tree.managed!.name.startsWith("#")) throw new Error("Expected a claimed pool checkout");
	if (tree.branch) {
		await git(tree.path, "switch", "--detach", "--no-overwrite-ignore", tree.head);
		await checked(cwd, { ...tree, branch: undefined }, protectedPaths);
	}
	provisioningSignal.getStore()?.throwIfAborted();
	await unlink(join(repo.root, ".worktrees/backlog", tree.managed!.name.slice(1)));
}

async function releaseFinished(repo: Repository, protectedPaths: string[], store: BacklogStore) {
	const claims = repo.trees.filter(t => t.pool && t.managed?.name.startsWith("#"));
	if (!claims.length) return repo;
	for (const tree of claims) {
		provisioningSignal.getStore()?.throwIfAborted();
		const id = tree.managed!.name.slice(1);
		const snapshot = await store.load(new Set([id]));
		if (snapshot.blocked?.has(id)) continue;
		const item = snapshot.items.get(id)?.item;
		if (releaseEligibility(repo.root, tree, item) !== "ready") continue;
		try { await releaseLocked(repo.current, tree, protectedPaths); }
		catch { provisioningSignal.getStore()?.throwIfAborted(); } // A blocked task keeps its claim.
	}
	return repository(repo.current);
}

async function reuse(repo: Repository, head: string, protectedPaths: string[], skip: (reason: string) => void) {
	const slots = repo.trees.filter(t => t.pool);
	slots.sort((a, b) => Number(b.head === head) - Number(a.head === head) || (b.recent ?? 0) - (a.recent ?? 0));
	for (const tree of slots) {
		if (tree.managed?.name !== `pool/${tree.pool}`) {
			skip(tree.managed?.name.startsWith("#") ? "claimed" : "not managed");
			continue;
		}
		const { blocked, summary } = await safety(repo, tree, protectedPaths);
		if (blocked) { skip(summary ?? blocked); continue; }
		await verify(repo.current, tree);
		if (tree.head !== head) {
			try {
				checkAdditions(tree.path, tree.head, head);
				await git(tree.path, "switch", "--detach", "--no-overwrite-ignore", head);
			} catch (error) {
				provisioningSignal.getStore()?.throwIfAborted();
				skip(error instanceof Error && error.message.startsWith("Refusing to overwrite ") ? "ignored file collision" : "checkout failed");
				continue;
			}
			await verify(repo.current, { ...tree, head });
			if (await dirty(tree.path)) { skip("dirty after checkout"); continue; }
		}
		const name = tree.managed!.name;
		const token = `${name}\n${randomUUID()}`;
		const file = join(await git(tree.path, "rev-parse", "--absolute-git-dir"), marker);
		const temp = `${file}-${randomUUID()}`;
		await writeFile(temp, token, { flag: "wx" });
		provisioningSignal.getStore()?.throwIfAborted();
		await rename(temp, file);
		return { path: tree.path, pool: tree.pool!, managed: { name, token } };
	}
}
