import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChildEnvironment } from "../background-tasks/subagents/manager.ts";
import { SUBAGENT_ORIGIN_ENV, SUBAGENT_TOKEN_ENV } from "../shared/subagent-protocol.ts";
import { backlogConfigPath, loadBacklogConfig } from "./config.ts";
import { type BacklogOperation, runBacklogOperations } from "./operations.ts";
import { sessionOrigin } from "./protection.ts";
import { BacklogStore } from "./store.ts";
import { mutateTask } from "./task.ts";
import { ask } from "./threads.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "backlog-protection-")));
const a = join(dir, "a"), b = join(dir, "b"), outside = join(dir, "another");
const store = new BacklogStore(join(dir, "store"));
const run = (cwd: string, ...ops: BacklogOperation[]) => runBacklogOperations(store, ops, { cwd });
const denied = (cwd: string, ...ops: BacklogOperation[]) => assert.rejects(run(cwd, ...ops), /protected root/);
const add = { action: "add", title: "Task", assignedTo: "bakery" };
async function create(cwd: string, options: Partial<BacklogOperation> = {}) {
	const [line] = await run(cwd, { ...add, ...options });
	return line.split(" ")[1];
}
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org",
	"-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: a, encoding: "utf8" }).trim();

try {
	delete process.env.BAKERY_ID;
	process.env.PI_CODING_AGENT_DIR = dir;
	for (const path of [a, b, outside, join(dir, "extensions")]) mkdirSync(path);
	git("init", "-q");
	git("commit", "-qm", "base", "--allow-empty");
	const linked = join(dir, "linked"), clone = join(dir, "clone");
	git("worktree", "add", "-q", "--detach", linked);
	git("clone", "-q", a, clone);
	mkdirSync(join(linked, "sub"));
	assert.deepEqual(loadBacklogConfig().protectedRoots, []);
	const both = await create(outside, { repos: [a, b] });
	writeFileSync(backlogConfigPath(), JSON.stringify({ protectedRoots: [a, b] }));
	const id = await create(join(linked, "sub"));
	const update = { action: "update", id };
	await run(a, { ...update, title: "Allowed" });
	await denied(outside, { ...add, repos: [linked] });
	await denied(clone, add);
	const impostor = join(dir, "impostor");
	mkdirSync(impostor);
	copyFileSync(join(linked, ".git"), join(impostor, ".git"));
	await denied(impostor, { ...add, repos: [a] });
	await denied(a, { ...add, repos: [a, b] });
	await denied(b, { ...update, id: both, repos: [b] });
	await denied(a, { ...update, repos: [b] });
	for (const op of [{ ...update, assignedTo: "", repos: [outside] }, { ...update, status: "done" },
		{ action: "append", id, text: "log" }, { action: "delete", id }, { action: "add", parent: id, title: "Inherited", repos: [a] }]) {
		await denied(outside, op);
	}
	const threadId = await mutateTask(store, id, item => ask(item, "Question?", "question").id);
	await assert.rejects(runBacklogOperations(store, [{ action: "reply", id, threadId, version: 1, text: "No" }],
		{ cwd: outside, interactive: true, sessionId: "test" }), /protected root/);

	const ordinary = await create(outside, { repos: [a], assignedTo: "", dependsOn: [id] });
	const assign = { ...update, id: ordinary, assignedTo: "bakery" };
	await denied(outside, { ...update, id: ordinary, title: "Unsaved" }, assign, { ...assign, assignedTo: "" });
	assert.equal((await store.load()).items.get(ordinary)?.item.title, "Task");
	await denied(outside, { ...add, assignedTo: "", parent: id, status: "in_progress" });
	assert.equal((await store.load()).items.get(id)?.item.status, "open");

	const grandparent = await create(outside, { assignedTo: "" });
	const parent = await create(outside, { parent: grandparent, assignedTo: "" });
	await create(outside, { parent, assignedTo: "", repos: [a] });
	await run(outside, { ...assign, id: parent });
	await create(a, { parent });
	await denied(outside, { ...update, id: parent, assignedTo: "" });
	await run(a, { ...update, id: parent, assignedTo: "" });
	await denied(outside, { ...assign, id: parent });
	await run(outside, { ...assign, id: grandparent });

	git("branch", `bakery-${id}`);
	await mutateTask(store, id, item => { item.bakery!.branch = `bakery-${id}`; });
	await denied(a, { ...add, parent: id }, { ...add, repos: [b] });
	assert.equal(git("for-each-ref", "refs/bakery/starts"), "");

	const env = createChildEnvironment("run", "token", a, sessionOrigin(outside));
	process.env[SUBAGENT_TOKEN_ENV] = env[SUBAGENT_TOKEN_ENV];
	process.env[SUBAGENT_ORIGIN_ENV] = env[SUBAGENT_ORIGIN_ENV];
	await denied(a, add);
	assert.equal(createChildEnvironment("nested", "token", a, sessionOrigin(a))[SUBAGENT_ORIGIN_ENV], outside);
	process.env[SUBAGENT_ORIGIN_ENV] = a;
	await run(outside, { ...update, title: "From authorized parent" });
	delete process.env[SUBAGENT_ORIGIN_ENV];
	await denied(a, add);
	delete process.env[SUBAGENT_TOKEN_ENV];

	await mutateTask(store, id, item => { item.bakery!.sessions = ["worker"]; });
	process.env.BAKERY_ID = id;
	process.env.BAKERY_MODE = "task";
	process.env.BAKERY_SESSION = "worker";
	const append = { action: "append", id, text: "progress" };
	await denied(clone, append);
	await run(linked, append);
	await denied(linked, { action: "add", title: "Protected child", parent: id, repos: [b] });
	delete process.env.BAKERY_ID;

	for (const invalid of ["{", "null", '{"protectedRoots":"/tmp"}', '{"protectedRoots":["relative"]}']) {
		writeFileSync(backlogConfigPath(), invalid);
		await assert.rejects(run(outside, { ...add, assignedTo: "" }), /invalid config/);
		await run(outside, { action: "read", id }, { action: "list" });
	}
} finally {
	rmSync(dir, { recursive: true, force: true });
}
