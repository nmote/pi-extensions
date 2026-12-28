import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspace } from "../../bakery/workspace.ts";
import { BacklogStore, formatItem, type BacklogItem } from "../backlog/store.ts";
import { mutateTask } from "../backlog/task.ts";
import { finish } from "./delivery.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "bakery-land-")));
const repo = join(home, "repo");
const store = new BacklogStore(join(home, "backlog"));
const id = "aaaaaa";
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const change = (cwd: string, text: string) => {
	writeFileSync(join(cwd, "file"), text);
	git(cwd, "add", "file");
	git(cwd, "commit", "-qm", text);
	return git(cwd, "rev-parse", "HEAD");
};
const configure = (delivery: string) => writeFileSync(join(home, "bakery.json"), JSON.stringify({ repositories: { [repo]: { delivery } } }));
try {
	Object.assign(process.env, { PI_CODING_AGENT_DIR: home, PI_BACKLOG_DIR: store.dir, BAKERY_DELIVERY: "local", BAKERY_TARGET: "main",
		GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.org", GIT_COMMITTER_EMAIL: "test@example.org", GIT_EDITOR: "true" });
	mkdirSync(repo);
	git(repo, "init", "-qb", "main");
	change(repo, "base");
	configure("local");
	const item: BacklogItem = { id, title: "Task", body: "", status: "in_progress", assignedTo: "bakery", repos: [repo],
		created: "1", updated: "1", parent: "bbbbbb" };
	await store.commit(new Map([[id, formatItem(item)], [item.parent!, formatItem({ ...item, id: item.parent!, parent: undefined, assignedTo: undefined })]]), []);
	const read = async () => (await store.load()).items.get(id)!.item;
	const open = async () => workspace(store, await read(), new AbortController().signal);
	const { cwd } = await open();
	const evidence = { summary: "resolved", validation: "tested", integration: "local" };
	const deliver = (prepared?: string) => mutateTask(store, id, (task, snapshot) => finish(task, snapshot, cwd, evidence, "main", prepared));
	change(cwd, "task");
	const advanced = change(repo, "upstream");
	const replay = await deliver();
	await assert.rejects(replay!.rebase!(), /rebase/);
	assert.equal((await open()).cwd, cwd, "resume the interrupted rebase in its original worktree");
	writeFileSync(join(cwd, "file"), "both");
	git(cwd, "add", "file");
	git(cwd, "rebase", "--continue");
	const commit = git(cwd, "rev-parse", "HEAD");
	assert.equal(git(cwd, "rev-parse", "HEAD^"), advanced);
	const prepared = (await deliver())!.prepare;
	mkdirSync(join(repo, ".git/hooks"), { recursive: true });
	const hook = join(repo, ".git/hooks/reference-transaction");
	writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	await assert.rejects(deliver(prepared), /transaction/);
	rmSync(hook);
	assert.equal(git(repo, "status", "--porcelain"), "", "a rejected ref transaction leaves the index and checkout alone");
	configure("pr");
	await assert.rejects(deliver(prepared), /PR delivery/);
	configure("local");
	writeFileSync(join(repo, "file"), "uncommitted");
	await assert.rejects(deliver(prepared), /dirty/);
	assert.equal(git(repo, "rev-parse", "HEAD"), advanced);
	git(repo, "restore", "file");
	// Recover a crash between updating the index and committing the ref transaction.
	git(repo, "read-tree", "-u", "-m", advanced, commit);
	const pending = await store.load();
	await finish(pending.items.get(id)!.item, pending, cwd, evidence, "main", prepared);
	assert.equal(git(repo, "rev-parse", "HEAD"), commit);
	// Lose the backlog write after fast-forward, then advance the target independently.
	const later = change(repo, "later");
	await deliver();
	assert.equal(git(repo, "rev-parse", "HEAD"), later);
	const done = await read();
	assert.equal(done.status, "done");
	assert.equal(done.bakery?.deliveries?.[0].commit, commit);
	assert.equal(done.bakery?.landing, undefined);
} finally { rmSync(home, { recursive: true, force: true }); }
