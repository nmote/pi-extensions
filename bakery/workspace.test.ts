import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BacklogOperation, runBacklogOperations } from "../exts/backlog/operations.ts";
import { BacklogStore } from "../exts/backlog/store.ts";
import { mutateTask } from "../exts/backlog/task.ts";
import { checkout } from "../exts/bakery/local.ts";
import { dependencyBlock } from "./model.ts";
import { workspace } from "./workspace.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "bakery-start-")));
const repo = join(dir, "repo");
const store = new BacklogStore(join(dir, "items"));
const root = checkout(repo);
const run = (op: BacklogOperation) => runBacklogOperations(store, [op], { cwd: repo });
const add = async (options: Partial<BacklogOperation>) => (await run({ action: "add", title: "Task", ...options }))[0].split(" ")[1];
const load = async (id: string) => (await store.load()).items.get(id)!.item;
const start = async (id: string) => workspace(store, await load(id), new AbortController().signal);

try {
	delete process.env.BAKERY_ID;
	Object.assign(process.env, { PI_BACKLOG_DIR: store.dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Test",
		GIT_COMMITTER_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.org", GIT_COMMITTER_EMAIL: "test@example.org" });
	mkdirSync(repo);
	root("init", "-b", "main");
	root("commit", "--allow-empty", "-m", "base");
	const parent = await add({ assignedTo: "bakery" });
	const early = await add({ parent });
	const legacy = await add({ parent });
	await mutateTask(store, legacy, item => { delete item.bakery!.start; });
	const ws = await start(parent);
	const git = checkout(ws.cwd);
	git("commit", "--allow-empty", "-m", "prerequisite");
	const tip = git("rev-parse", "HEAD");
	writeFileSync(join(ws.cwd, "pending"), "pending");
	git("add", "pending");
	const dependency = await add({ parent, assignedTo: "" });
	await mutateTask(store, parent, item => { item.bakery!.sessions = [ws.session]; });
	Object.assign(process.env, { BAKERY_ID: parent, BAKERY_MODE: "task", BAKERY_SESSION: ws.session });
	const [added] = await runBacklogOperations(store, [{ action: "add", title: "Child", parent, dependsOn: [dependency] }], { cwd: ws.cwd });
	delete process.env.BAKERY_ID;
	const child = added.split(" ")[1];
	assert.ok(dependencyBlock(await store.load(), await load(child)));
	assert.equal(root("rev-parse", `refs/bakery/starts/${tip}`), tip);
	const other = await add({ parent, repos: [join(dir, "other")] });
	assert.equal((await load(other)).bakery?.start, "default");

	git("commit", "--amend", "-m", "rewrite");
	const rewritten = git("rev-parse", "HEAD");
	assert.equal((await start(early)).base, root("rev-parse", "main"));
	root("branch", `bakery-${legacy}`);
	await assert.rejects(start(legacy), /unused/);
	root("branch", "-d", `bakery-${legacy}`);
	git("commit", "--allow-empty", "-m", "advance");
	assert.equal((await start(legacy)).base, rewritten);
	await run({ action: "update", id: dependency, status: "done" });
	const delegated = await start(child);
	const task = checkout(delegated.cwd);
	assert.equal(task("rev-parse", "HEAD"), tip);
	assert.equal((await load(child)).bakery?.base, tip);
	assert.ok(!existsSync(join(delegated.cwd, "pending")));
	task("commit", "--allow-empty", "-m", "child work");
	const work = task("rev-parse", "HEAD");
	git("branch", "-m", "moved");
	assert.equal((await start(child)).base, tip);
	assert.equal(task("rev-parse", "HEAD"), work);
	await assert.rejects(add({ parent }), /refs\/heads\/bakery-/);

	const manual = await add({ parent, assignedTo: "" });
	git("branch", "-m", ws.branch);
	await run({ action: "update", id: manual, assignedTo: "bakery" });
	assert.equal((await load(manual)).bakery?.start, git("rev-parse", "HEAD"));
	await mutateTask(store, manual, item => { item.bakery!.start = "a".repeat(40); });
	await assert.rejects(start(manual), /aaaaaaaa/);
	assert.equal((await load(manual)).bakery?.branch, undefined);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
