import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BacklogOperation, runBacklogOperations } from "../exts/backlog/operations.ts";
import { autonomous, describePolicy } from "../exts/backlog/pr-policy.ts";
import { BacklogStore, formatItem, parseItem } from "../exts/backlog/store.ts";
import { mutateTask } from "../exts/backlog/task.ts";
import { checkout } from "../exts/bakery/local.ts";
import { assigned, dependencyBlock } from "./model.ts";
import { injectBlocked } from "./fixtures/blocked.ts";
import { workspace } from "./workspace.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "bakery-start-")));
const repo = join(dir, "repo");
const store = new BacklogStore(join(dir, "items"));
const root = checkout(repo);
const run = (op: BacklogOperation) => runBacklogOperations(store, [op], { cwd: repo, interactive: true, sessionId: "interactive" });
const add = async (options: Partial<BacklogOperation>) => (await run({ action: "add", title: "Task", ...options }))[0].split(" ")[1];
const load = async (id: string) => (await store.load()).items.get(id)!.item;
const start = async (id: string) => workspace(store, await load(id), new AbortController().signal);
const active = (id: string) => readdirSync(checkout(join(repo, ".worktrees/backlog", id))("rev-parse", "--absolute-git-dir"))
	.some(file => file.startsWith(`pi-active-${process.pid}-`));

try {
	delete process.env.BAKERY_ID;
	Object.assign(process.env, { PI_CODING_AGENT_DIR: dir, PI_BACKLOG_DIR: store.dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Test",
		GIT_COMMITTER_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.org", GIT_COMMITTER_EMAIL: "test@example.org" });
	const configure = (supervision?: string, delivery = "pr") => writeFileSync(join(dir, "bakery.json"), JSON.stringify({ repositories: {
		[repo]: { delivery, supervision }, [join(dir, "other")]: { delivery: "pr", supervision: "autonomous" },
	} }));
	configure("autonomous");
	mkdirSync(repo);
	root("init", "-b", "main");
	root("commit", "--allow-empty", "-m", "base");
	const parent = await add({ assignedTo: "bakery", repos: [repo, join(dir, "other")] });
	const early = await add({ parent });
	const legacy = await add({ parent });
	await mutateTask(store, legacy, item => { delete item.bakery!.start; });
	const stale = await load(early);
	await run({ action: "update", id: early, supervision: "supervised" });
	const damaged = await add({ assignedTo: "bakery" });
	await mutateTask(store, damaged, item => { item.bakery = { reviewed: "legacy" }; });
	await assert.rejects(run({ action: "update", id: damaged, title: "Changed" }), /last record/);
	await (await start(damaged)).release!();
	assert.equal(autonomous(await load(damaged)), false);
	const ws = await start(parent);
	configure(undefined, "local");
	assert.doesNotMatch((await run({ action: "read", id: parent }))[0], /PR supervision/);
	assert.equal(describePolicy(await load(early)), "");
	configure();
	assert.equal(autonomous(await load(parent)), true);
	assert.match((await run({ action: "read", id: parent }))[0], /autonomous \(frozen, repository\)/);
	await assert.rejects(run({ action: "update", id: parent, supervision: "default" }), /after provisioning/);
	const git = checkout(ws.cwd);
	const dependency = await add({ parent, assignedTo: "" });
	await mutateTask(store, parent, item => { item.bakery!.sessions = [ws.session]; });
	Object.assign(process.env, { BAKERY_ID: parent, BAKERY_MODE: "task", BAKERY_SESSION: ws.session });
	const worker = (op: BacklogOperation) => runBacklogOperations(store, [op], { cwd: ws.cwd });
	const [added] = await worker({ action: "add", title: "Child", parent, assignedTo: "", dependsOn: [dependency] });
	const child = added.split(" ")[1];
	assert.ok(!assigned(await load(child)));
	assert.equal((await load(child)).bakery?.start, undefined);
	git("commit", "--allow-empty", "-m", "prerequisite");
	const tip = git("rev-parse", "HEAD");
	writeFileSync(join(ws.cwd, "pending"), "pending");
	git("add", "pending");
	await worker({ action: "update", id: child, assignedTo: "bakery" });
	delete process.env.BAKERY_ID;
	assert.ok(assigned(await load(child)));
	assert.ok(dependencyBlock(await store.load(), await load(child)));
	assert.equal(root("rev-parse", `refs/bakery/starts/${tip}`), tip);
	const other = await add({ parent, repos: [join(dir, "other")] });
	assert.equal((await load(other)).bakery?.start, "default");
	assert.equal((await load(other)).supervision, undefined);
	assert.match(describePolicy(await load(other)), /autonomous \(pending, repository\)/);
	assert.equal(autonomous(await load(other)), false);

	git("commit", "--amend", "-m", "rewrite");
	const rewritten = git("rev-parse", "HEAD");
	await run({ action: "update", id: child, repos: [repo, join(dir, "label")] });
	configure("autonomous");
	const fresh = await workspace(store, stale, new AbortController().signal, "branch");
	assert.deepEqual((await load(early)).bakery?.policy, { mode: "supervised", source: "override" });
	assert.equal(autonomous(await load(parent)), true);
	configure();
	assert.equal(fresh.base, root("rev-parse", "main"));
	assert.ok(active(early));
	await fresh.release!();
	assert.ok(!active(early));
	root("branch", `bakery-${legacy}`);
	await assert.rejects(start(legacy), /unused/);
	assert.ok(!active(legacy));
	root("branch", "-d", `bakery-${legacy}`);
	git("commit", "--allow-empty", "-m", "advance");
	const retried = await start(legacy);
	assert.equal(retried.base, rewritten);
	await retried.release!();
	assert.deepEqual((await load(legacy)).bakery?.policy, { mode: "supervised", source: "default" });
	await mutateTask(store, legacy, item => { delete item.bakery!.policy; });
	configure("autonomous");
	await (await start(legacy)).release!();
	assert.equal(autonomous(await load(legacy)), false);
	assert.match(describePolicy(await load(legacy)), /supervised \(legacy/);
	await assert.rejects(run({ action: "update", id: legacy, supervision: "autonomous" }), /after provisioning/);
	const inconsistent = await load(early);
	inconsistent.bakery!.policy!.mode = "autonomous";
	assert.equal(autonomous(inconsistent), false);
	assert.throws(() => parseItem(early, formatItem(inconsistent)), /inconsistent bakery policy/);
	await run({ action: "update", id: dependency, status: "done" });
	const delegated = await start(child);
	await assert.rejects(run({ action: "update", id: child, parent: other }), /independent delivery/);
	await assert.rejects(run({ action: "update", id: child, repos: [join(dir, "other"), repo] }), /provisioned/);
	const task = checkout(delegated.cwd);
	assert.equal(task("rev-parse", "HEAD"), tip);
	assert.equal((await load(child)).bakery?.base, tip);
	assert.ok(!existsSync(join(delegated.cwd, "pending")));
	task("commit", "--allow-empty", "-m", "child work");
	const work = task("rev-parse", "HEAD");
	git("branch", "-m", "moved");
	await delegated.release!();
	task("switch", "--detach");
	const resumed = await start(child);
	assert.equal(task("branch", "--show-current"), delegated.branch);
	assert.equal(resumed.base, tip);
	await resumed.release!();
	assert.equal(task("rev-parse", "HEAD"), work);
	await assert.rejects(add({ parent }), /refs\/heads\/bakery-/);

	const guarded = await add({ assignedTo: "bakery" });
	const blocked = new Map([[guarded, "synthetic conflict"]]);
	const restore = injectBlocked(blocked);
	try {
		await assert.rejects(start(guarded), /synthetic conflict/);
		assert(!existsSync(join(repo, ".worktrees/backlog", guarded)), "conflicted work is not provisioned");
	} finally { restore(); }

	const manual = await add({ parent, assignedTo: "" });
	git("branch", "-m", ws.branch);
	await run({ action: "update", id: manual, assignedTo: "bakery" });
	assert.equal((await load(manual)).bakery?.start, git("rev-parse", "HEAD"));
	await mutateTask(store, manual, item => { item.bakery!.start = "a".repeat(40); });
	await assert.rejects(start(manual), /aaaaaaaa/);
	assert.equal((await load(manual)).bakery?.branch, undefined);
	await ws.release!();
} finally {
	rmSync(dir, { recursive: true, force: true });
}
