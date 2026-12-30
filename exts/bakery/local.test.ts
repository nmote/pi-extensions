import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { workspace } from "../../bakery/workspace.ts";
import { injectBlocked } from "../../bakery/fixtures/blocked.ts";
import { BacklogStore, formatItem, type BacklogItem } from "../backlog/store.ts";
import { descriptionKey, mutateTask } from "../backlog/task.ts";
import { deliver as publish } from "./delivery.ts";
import bakery from "./index.ts";
import { withRepoLock } from "./local.ts";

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
const other = join(home, "other");
const configure = (delivery: string) => writeFileSync(join(home, "bakery.json"), JSON.stringify({ repositories: { [repo]: { delivery }, [other]: { delivery } } }));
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
	const childCommit = change(cwd, "task");
	const child = { ...item, id: "ffffff", parent: id, status: "done" as const, bakery: {
		checkpoints: [{ ...evidence, repo, at: "1", branch: "child", commit: childCommit, recipient: id }],
	} };
	await store.commit(new Map([[child.id, formatItem(child)]]), []);
	const deliver = (prepared?: string, integrated?: string[]) => mutateTask(store, id, (task, snapshot) =>
		publish(task, snapshot, cwd, { ...evidence, integrated }, "checkpoint", "main", prepared));
	const advanced = change(repo, "upstream");
	const replay = await deliver();
	assert.ok(replay && "rebase" in replay);
	await assert.rejects(replay.rebase!(), /rebase/);
	assert.equal((await open()).cwd, cwd, "resume the interrupted rebase in its original worktree");
	writeFileSync(join(cwd, "file"), "both");
	git(cwd, "add", "file");
	git(cwd, "rebase", "--continue");
	const commit = git(cwd, "rev-parse", "HEAD");
	assert.equal(git(cwd, "rev-parse", "HEAD^"), advanced);
	async function worker(id: string, root: string) {
		const task = { ...item, id, repos: [root], parent: undefined };
		await store.commit(new Map([[id, formatItem(task)]]), []);
		const { cwd, session } = await workspace(store, task, new AbortController().signal);
		await mutateTask(store, id, latest => {
			latest.bakery!.sessions = [session];
			latest.bakery!.reviewed = descriptionKey(latest);
		});
		writeFileSync(join(cwd, id), id);
		git(cwd, "add", id);
		git(cwd, "commit", "-qm", id);
		Object.assign(process.env, { BAKERY_ID: id, BAKERY_SESSION: session, BAKERY_MODE: "task", BAKERY_ROOT: root });
		let tool: any;
		bakery({ on() {}, events: { on() {} }, registerTool(t: any) { if (t.name === "finish") tool = t; } } as unknown as ExtensionAPI);
		const ctx = { cwd, hasPendingMessages: () => false, sessionManager: { getBranch: () => [] }, ui: { notify() {} } };
		return (validation: string) => tool.execute("call", { ...evidence, validation }, AbortSignal.timeout(15_000), undefined, ctx);
	}
	const competitor = await worker("cccccc", repo);
	const blocked = new Map([["cccccc", "synthetic conflict"]]);
	const restore = injectBlocked(blocked);
	try {
		const before = git(repo, "rev-parse", "main");
		await assert.rejects(competitor("tested"), /synthetic conflict/);
		assert.equal(git(repo, "rev-parse", "main"), before, "conflicted delivery does not touch Git");
		assert.equal((await store.load()).items.get("cccccc")!.item.bakery?.deliveries, undefined);
	} finally { restore(); }
	await assert.rejects(deliver(), /Confirm which rebased child/);
	const intent = await deliver(undefined, [childCommit]);
	assert.ok(intent && "prepare" in intent);
	const prepared = intent.prepare;
	await assert.rejects(competitor("tested"), /interrupted landing of aaaaaa/);
	mkdirSync(join(repo, ".git/hooks"), { recursive: true });
	const hook = join(repo, ".git/hooks/reference-transaction");
	writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	await assert.rejects(deliver(prepared), /transaction|ref updates aborted by hook/);
	rmSync(hook);
	assert.equal(git(repo, "status", "--porcelain"), "", "a rejected ref transaction leaves the index and checkout alone");
	configure("pr");
	await assert.rejects(deliver(prepared), /authority changed/);
	configure("local");
	writeFileSync(join(repo, "file"), "uncommitted");
	await assert.rejects(deliver(prepared), /dirty/);
	assert.equal(git(repo, "rev-parse", "HEAD"), advanced);
	git(repo, "restore", "file");
	// Recover a crash between updating the index and committing the ref transaction.
	git(repo, "read-tree", "-u", "-m", advanced, commit);
	const pending = await store.load();
	await publish(pending.items.get(id)!.item, pending, cwd, evidence, "checkpoint", "main", prepared);
	assert.equal(git(repo, "rev-parse", "HEAD"), commit);
	// Lose the backlog write after fast-forward, then advance the target independently.
	const later = change(repo, "later");
	const resume = (action: "checkpoint" | "finish") => mutateTask(store, id, (task, snapshot) =>
		publish(task, snapshot, cwd, { ...evidence, validation: "retry" }, action, "main"));
	await assert.rejects(resume("finish"), /interrupted checkpoint/);
	await resume("checkpoint");
	await resume("checkpoint");
	const recovered = await read();
	assert.equal(recovered.status, "in_progress");
	assert.equal(recovered.bakery?.checkpoints?.length, 1);
	assert.equal(recovered.bakery?.checkpoints?.[0].validation, "tested");
	assert.equal(recovered.bakery?.checkpoints?.[0].accepted, commit);
	assert.equal(recovered.bakery?.deliveries, undefined);
	assert.deepEqual(recovered.bakery?.integrations, [{ child: child.id, commit: childCommit, into: commit }]);
	assert.equal(recovered.bakery?.rebaseHandoffs, undefined);
	await resume("finish");
	assert.equal(git(repo, "rev-parse", "HEAD"), later);
	const done = await read();
	assert.equal(done.status, "done");
	assert.equal(done.bakery?.deliveries?.[0].commit, commit);
	assert.equal(done.bakery?.landing, undefined);

	mkdirSync(other);
	git(other, "init", "-qb", "main");
	change(other, "other base");
	const independent = await worker("dddddd", other);
	const alias = join(home, "alias");
	symlinkSync(repo, alias);
	assert.match((await competitor("tested")).content[0].text, /Revalidate/);
	const workers = [competitor, await worker("eeeeee", repo)];
	const waiting = await withRepoLock(alias, async () => {
		const finishes = workers.map(run => run("before race"));
		assert.equal((await independent("tested")).terminate, true);
		assert.equal(git(repo, "rev-parse", "HEAD"), later);
		return finishes;
	});
	const results = await Promise.all(waiting);
	assert.equal(results.filter(result => result.terminate).length, 1);
	const loser = results.findIndex(result => !result.terminate);
	assert.match(results[loser].content[0].text, /Revalidate/);
	const retry = ["cccccc", "eeeeee"][loser];
	const readRetry = async () => (await store.load()).items.get(retry)!.item;
	assert.equal((await readRetry()).bakery?.deliveries, undefined);
	assert.equal((await workers[loser]("retested")).terminate, true);
	assert.equal((await readRetry()).bakery?.deliveries?.[0].validation, "retested");
	for (const id of ["cccccc", "eeeeee"]) assert.equal(git(repo, "show", `main:${id}`), id);
} finally { rmSync(home, { recursive: true, force: true }); }
