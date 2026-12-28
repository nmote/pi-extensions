import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, readFile, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { realPathOf } from "../auto-approve/realpath.ts";
import { repoLabel } from "../backlog/repo.ts";
import { BacklogStore, backlogDir, isItemId } from "../backlog/store.ts";

const run = promisify(execFile);
export const provisioningSignal = new AsyncLocalStorage<AbortSignal>();
async function git(cwd: string, ...args: string[]) {
	const signal = provisioningSignal.getStore();
	signal?.throwIfAborted();
	const { stdout } = await run("git", args, { cwd, signal, maxBuffer: 64 * 1024 * 1024 });
	return stdout.replace(/\n$/, "");
}

export interface Worktree {
	path: string;
	head: string;
	branch?: string;
	locked: boolean;
	managed?: { name: string; token: string };
}

export interface Repository {
	root: string;
	current: string;
	trees: Worktree[];
}

const validName = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;
const marker = "pi-worktree";

async function ownership(root: string, path: string): Promise<Worktree["managed"]> {
	const [prefix, namespace, key, ...rest] = relative(root, path).split(sep);
	if (prefix !== ".worktrees" || rest.length || !key) return;
	const name = namespace === "named" && validName.test(key) ? key : namespace === "backlog" && isItemId(key) ? `#${key}` : undefined;
	if (!name) return;
	try {
		if (await realpath(path) !== path || await git(path, "rev-parse", "--show-toplevel") !== path) return;
		const admin = await git(path, "rev-parse", "--absolute-git-dir");
		if (dirname(admin) !== join(root, ".git/worktrees")) return;
		const token = await readFile(join(admin, marker), "utf8");
		if (token.startsWith(`${name}\n`)) return { name, token };
	} catch { /* Missing or inaccessible metadata never establishes ownership. */ }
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
	await Promise.all(trees.map(async tree => { tree.managed = await ownership(root, tree.path); }));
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

/** Provision a detached checkout without touching the current index or creating a branch. */
export async function provision(repo: Repository, name: string, startRef?: string) {
	const backlog = name.startsWith("#");
	const key = backlog ? name.slice(1) : name;
	if (backlog) {
		if (!isItemId(key)) throw new Error(`Invalid backlog ID: ${name}`);
		const { items, errors } = await new BacklogStore(backlogDir()).load(new Set([key]));
		const item = items.get(key)?.item;
		if (!item) throw new Error(errors.get(key) ?? `Unknown backlog item: ${name}`);
		if (!item.repos.includes(repoLabel(repo.root, repo.root))) throw new Error(`${name} does not belong to this repository`);
	} else if (!validName.test(key)) throw new Error("Use a simple worktree name or # followed by a backlog ID");
	const parent = join(repo.root, ".worktrees", backlog ? "backlog" : "named");
	const path = join(parent, key);
	const destination = { cwd: path, backlogId: backlog ? key : undefined };
	const existing = repo.trees.find(t => t.path === path);
	if (existing) {
		if (existing.managed?.name !== name || (await ownership(repo.root, path))?.token !== existing.managed.token) {
			throw new Error(`Not a managed worktree: ${path}`);
		}
		return { ...destination, managed: existing.managed };
	}
	const base = startRef ?? (backlog ? await baseBranch(repo.root) : "HEAD");
	if (await git(repo.root, "ls-files", "--", ".worktrees")) throw new Error(".worktrees contains tracked files");
	await directory(dirname(parent));
	await directory(parent);
	// Reserve the leaf exclusively: Git would also accept someone else's empty directory.
	await mkdir(path);
	try {
		await exclude(repo);
		await git(repo.current, "worktree", "add", "--detach", path, base);
	} catch (error) {
		await rmdir(path).catch(() => {}); // Never recursively remove a partial checkout.
		throw error;
	}
	const admin = await git(path, "rev-parse", "--absolute-git-dir");
	const token = `${name}\n${randomUUID()}`;
	await writeFile(join(admin, marker), token, { flag: "wx" });
	return { ...destination, managed: { name, token } };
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

// Expiry can leave a commit only on the old side of a reflog entry.
export async function reflog(cwd: string, ref: string) {
	const file = await git(cwd, "rev-parse", "--path-format=absolute", "--git-path", `logs/${ref}`);
	const log = await readFile(file, "utf8");
	return log.trimEnd().split("\n").map(line => {
		const match = /^([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) [^\t]+(?:\t(.*))?$/.exec(line);
		if (!match) throw new Error("Cannot verify reflog");
		return { old: match[1], head: match[2], action: match[3] ?? "" };
	});
}

// Switching Pi sessions changes the logical checkout, not the process cwd.
export async function markActive(cwd: string) {
	const repo = await repository(cwd);
	if (!repo.trees.find(t => t.path === repo.current)?.managed) return;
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

export async function safety(repo: Repository, tree: Worktree, protectedPaths: string[], superseded?: ReadonlySet<string>) {
	const path = tree.path;
	if (!tree.managed || path === repo.root) return { blocked: "not managed" };
	if (path === repo.current || process.cwd() === path || process.cwd().startsWith(path + sep)) return { blocked: "in use by Pi" };
	if (tree.locked) return { blocked: "locked" };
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
		const operations = ["rebase-apply", "rebase-merge", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_START", "sequencer", "index.lock", "HEAD.lock"];
		const files = await readdir(admin);
		if (files.some(active)) return { blocked: "in use by Pi" };
		if (files.some(file => operations.includes(file))) return { blocked: "Git operation in progress" };
		// Even without --directory, Git collapses nested repositories to a trailing slash.
		if ((await git(path, "ls-files", "--others", "--ignored", "--exclude-standard", "-z")).includes("/\0")) {
			return { blocked: "contains an ignored repository" };
		}
		const base = await baseBranch(repo.root).catch(() => undefined);
		const merged = base && !await git(path, "rev-list", "-1", `${base}..HEAD`);
		// Removal also drops the linked checkout's HEAD reflog, not just its current tip.
		if (superseded && await git(path, "for-each-ref", "--format=%(refname)", "refs/worktree/", "refs/rewritten/", "refs/bisect/")) {
			return { blocked: "worktree-specific refs" };
		}
		const heads = superseded
			? (await reflog(path, "HEAD")).flatMap(e => [e.old, e.head]).filter(hash => !/^0+$/.test(hash))
			: (await git(path, "reflog", "show", "--format=%H", "HEAD")).split("\n").filter(Boolean);
		const orphan = (await git(path, "--no-replace-objects", "rev-list", ...(superseded?.size ? [] : ["-1"]), "HEAD", ...new Set(heads), "--not", "--branches"))
			.split("\n").find(hash => hash && !superseded?.has(hash));
		if (orphan) return { blocked: `no local branch contains commit ${orphan.slice(0, 8)}` };
		return { status: merged ? "merged" : tree.branch ? "branch preserved" : "detached, commits preserved" };
	} catch { return { blocked: "cannot verify safety" }; }
}

export async function remove(cwd: string, selected: Worktree, protectedPaths: string[], superseded?: ReadonlySet<string>) {
	const repo = await repository(cwd);
	const tree = repo.trees.find(t => t.path === selected.path);
	if (!tree?.managed || tree.managed.token !== selected.managed?.token || tree.head !== selected.head || tree.branch !== selected.branch) {
		throw new Error(`Worktree changed: ${selected.path}`);
	}
	const { blocked } = await safety(repo, tree, protectedPaths, superseded);
	if (blocked) throw new Error(`${tree.path}: ${blocked}`);
	if ((await ownership(repo.root, tree.path))?.token !== tree.managed.token ||
		await git(tree.path, "branch", "--show-current") !== (tree.branch ?? "") || await git(tree.path, "rev-parse", "HEAD") !== tree.head) {
		throw new Error(`Worktree changed: ${tree.path}`);
	}
	await git(repo.root, "worktree", "remove", tree.path);
}
