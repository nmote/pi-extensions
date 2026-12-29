import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visiblePids } from "../../bakery/fixtures/proc.ts";
import { injectBlocked } from "../../bakery/fixtures/blocked.ts";
import { repoLabel } from "../backlog/repo.ts";
import { BacklogStore, formatItem } from "../backlog/store.ts";
import { provision, releaseLocked, removeLocked, repository } from "./git.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-pool-")));
const root = join(dir, "repo");
const previous = { ...process.env };
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.PI_BACKLOG_DIR = join(dir, "items");
const store = new BacklogStore(process.env.PI_BACKLOG_DIR);
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.org", ...args], { cwd: dir, stdio: "pipe", encoding: "utf8" }).trim();
const tree = async (path: string) => (await repository(root)).trees.find(t => t.path === path)!;
try {
	git("init", "-b", "main", root);
	git("-C", root, "config", "worktree.useRelativePaths", "true");
	writeFileSync(join(root, ".gitignore"), "build\n");
	git("-C", root, "add", ".");
	git("-C", root, "commit", "-m", "base");
	const item = (id: string, status: "done" | "open" = "open") => formatItem({ id, title: id, status, repos: [repoLabel(root, root)], body: "", created: "0", updated: "0" });
	await store.commit(new Map(["abc111", "abc222", "abc333", "abc444", "abc555"].map(id => [id, item(id)])), []);
	const repo = await repository(root);
	const a = await provision(repo, "#abc111", undefined, { activate: true });
	assert.equal(readlinkSync(a.cwd), "../pool/1");
	const original = await tree(a.physical);
	const stamp = () => statSync(join(a.physical, ".gitignore"), { bigint: true }).mtimeNs;
	const before = stamp();
	writeFileSync(join(a.physical, "build"), "cache");
	await assert.rejects(releaseLocked(root, original, []), /in use by Pi/);
	await a.release!();
	await assert.rejects(provision(repo, "#abc111", undefined, { fresh: true }), /Already claimed/);
	const alias = join(root, ".worktrees/backlog/abc444");
	for (const target of ["../pool/1", "abc111", "../pool/7", root]) {
		symlinkSync(target, alias);
		await assert.rejects(repository(root), /claim/);
		unlinkSync(alias);
	}
	const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { cwd: a.physical });
	try {
		await once(child, "spawn");
		visiblePids.add(child.pid!);
		await assert.rejects(releaseLocked(root, original, []), /in use/);
	} finally {
		visiblePids.delete(child.pid!);
		child.stdin.end();
		await once(child, "exit");
	}
	await store.commit(new Map([["abc111", item("abc111", "done")]]), []);
	writeFileSync(join(root, "change"), "next");
	git("-C", root, "add", "change");
	git("-C", root, "commit", "-m", "next");
	const blocked = new Map([["abc111", "synthetic conflict"]]);
	const restore = injectBlocked(blocked);
	const held = await provision(repo, "#abc555").finally(restore);
	assert.notEqual(held.physical, a.physical, "an unrelated claim does not reuse conflicted work");
	assert.ok(existsSync(a.cwd), "the conflicted claim is retained");
	const tasks = await Promise.all([provision(repo, "#abc222"), provision(repo, "#abc333")]);
	assert.notEqual(tasks[0].physical, tasks[1].physical);
	const warm = tasks.find(t => t.physical === a.physical)!;
	assert(!existsSync(a.cwd));
	assert.notEqual(warm.managed.token, a.managed.token);
	assert.equal(stamp(), before);
	assert.equal(readFileSync(join(warm.cwd, "build"), "utf8"), "cache");
	assert.equal(readFileSync(join(warm.cwd, "change"), "utf8"), "next");
	const claimed = await tree(warm.physical);
	await assert.rejects(releaseLocked(root, { ...claimed, managed: { ...warm.managed, token: a.managed.token } }, []), /changed/);
	await releaseLocked(root, claimed, []);
	writeFileSync(join(root, "build"), "tracked");
	git("-C", root, "add", "-f", "build");
	git("-C", root, "commit", "-m", "conflict");
	const cold = await provision(repo, "#abc444");
	assert.notEqual(cold.physical, warm.physical);
	assert.equal(readFileSync(join(warm.physical, "build"), "utf8"), "cache");
	await releaseLocked(root, await tree(cold.physical), []);
	const exact = await provision(repo, "#abc444", claimed.head);
	assert.equal(exact.physical, warm.physical);
	git("-C", exact.cwd, "commit", "--allow-empty", "-m", "detached ancestor");
	const ancestor = await tree(exact.physical);
	const tip = git("-C", exact.cwd, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "delivery");
	git("-C", root, "update-ref", `refs/bakery/handoffs/${tip}`, tip);
	await releaseLocked(root, ancestor, []);
	const untracked = join(warm.physical, "notes");
	writeFileSync(untracked, "keep");
	assert.equal((await provision(repo, "#abc444", ancestor.head)).physical, cold.physical);
	assert.equal(readFileSync(untracked, "utf8"), "keep");
	unlinkSync(untracked);
	await removeLocked(root, await tree(warm.physical), []);
	assert(!existsSync(warm.physical));
} finally {
	process.env = previous;
	rmSync(dir, { recursive: true, force: true });
}
