import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isItemId } from "../backlog/store.ts";
import { marker, registrations, validToken } from "../worktrees/metadata.ts";

function metadata(path: string) {
	const stat = lstatSync(path);
	if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192) throw new Error("Invalid Git metadata");
	return readFileSync(path, "utf8");
}

function pointer(base: string, value: string) {
	const raw = value.replace(/\r?\n$/, "");
	const path = resolve(base, raw);
	if (realpathSync.native(isAbsolute(raw) ? raw : `${base}/${raw}`) !== path) throw new Error("Redirected Git metadata");
	return path;
}

function directoryId(path: string) {
	const stat = lstatSync(path, { bigint: true });
	if (!stat.isDirectory() || realpathSync.native(path) !== path) throw new Error("Invalid Git directory");
	return `${stat.dev}:${stat.ino}`;
}

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).replace(/\n$/, "");
}

// Discover only for the supervisor's session cwd. A child or tool cwd cannot introduce a new grant.
export function linkedWorktree(cwd: string) {
	try {
		let tree = realpathSync.native(cwd);
		while (!lstatSync(join(tree, ".git"), { throwIfNoEntry: false })) {
			if (dirname(tree) === tree) return;
			tree = dirname(tree);
		}
		const file = join(tree, ".git");
		const link = metadata(file);
		if (!link.startsWith("gitdir: ")) return;
		const admin = pointer(tree, link.slice(8));
		const common = dirname(dirname(admin));
		const root = dirname(common);
		if (dirname(admin) !== join(root, ".git/worktrees") || tree === root ||
			pointer(admin, metadata(join(admin, "commondir"))) !== common ||
			pointer(admin, metadata(join(admin, "gitdir"))) !== file) return;
		const identity = [tree, common, admin].map(directoryId);
		const trees = registrations(git(root, "worktree", "list", "--porcelain", "-z"));
		if (trees[0]?.path !== root || trees.filter(t => t.path === tree).length !== 1 ||
			git(tree, "rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir") !== [tree, admin, common].join("\n")) return;

		const backlog = join(root, ".worktrees/backlog");
		const id = basename(cwd);
		let token: string | undefined;
		if (/\/\.worktrees\/pool\/[^/]+$/i.test(tree)) {
			const slot = basename(tree);
			if (tree !== join(root, ".worktrees/pool", slot) || !/^[1-9]\d*$/.test(slot) ||
				!isItemId(id) || cwd !== join(backlog, id) || realpathSync.native(backlog) !== backlog ||
				readlinkSync(cwd) !== `../pool/${slot}` || trees.some(t => t.path === cwd)) return;
			for (const entry of readdirSync(backlog, { withFileTypes: true })) {
				if (entry.isSymbolicLink() && entry.name !== id && realpathSync.native(join(backlog, entry.name)) === tree) return;
			}
			token = metadata(join(admin, marker));
			if (!validToken(`pool/${slot}`, token)) return;
		} else if (/\/\.worktrees\/backlog\/[^/]+$/i.test(cwd) && cwd !== tree) return;
		if (process.env.BAKERY_ID) {
			if (root !== process.env.BAKERY_ROOT || cwd !== join(backlog, process.env.BAKERY_ID)) return;
			if (!token) {
				token = metadata(join(admin, marker));
				if (!validToken(`#${id}`, token)) return;
			}
			if (token !== process.env.BAKERY_WORKTREE_TOKEN) return;
		}
		return { common, admin, tree, identity, token };
	} catch { return; } // Missing, inaccessible or malformed metadata establishes no authority.
}
