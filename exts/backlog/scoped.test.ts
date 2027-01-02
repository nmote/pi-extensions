import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUBAGENT_TOKEN_ENV } from "../shared/subagent-protocol.ts";
import { type BacklogOperation, runBacklogOperations } from "./operations.ts";
import { BacklogStore } from "./store.ts";
import { descriptionKey, mutateTask } from "./task.ts";
import { ask, sendMessage } from "./threads.ts";

const cwd = mkdtempSync(join(tmpdir(), "backlog-scope-"));
const store = new BacklogStore(join(cwd, "store"));
const env = { ...process.env };
process.env.PI_CODING_AGENT_DIR = cwd;
const ctx = { cwd, interactive: true, sessionId: "interactive" };
const run = (...ops: BacklogOperation[]) => runBacklogOperations(store, ops, ctx);
const item = async (id: string) => (await store.load()).items.get(id)!.item;
async function add(title: string, options: Partial<BacklogOperation> = {}) {
	const [line] = await run({ action: "add", title, ...options });
	return line.split(" ")[1];
}

try {
	delete process.env.BAKERY_ID;
	delete process.env[SUBAGENT_TOKEN_ENV];
	const outside = await add("Outside");
	const id = await add("Root", { supervision: "supervised", assignedTo: "bakery", parent: outside, status: "in_progress" });
	const child = await add("Child", { parent: id, assignedTo: "other", supervision: "autonomous" });
	const other = await add("Other", { parent: id });
	const done = await add("Done", { parent: id, status: "done", assignedTo: "" });
	const planned = await add("Human plan", { parent: id, assignedTo: "" });
	const nested = await add("Nested", { parent: other, assignedTo: "" });
	const active = await add("Active", { parent: id, assignedTo: "", status: "in_progress" });
	const elsewhere = join(cwd, "elsewhere");
	const foreign = await add("Foreign", { parent: id, assignedTo: "", repos: [elsewhere] });
	const multi = await add("Multi", { parent: id, assignedTo: "", repos: [cwd, elsewhere] });
	assert.equal((await item(foreign)).supervision, "supervised");
	await run({ action: "update", id: foreign, supervision: "autonomous" });
	assert.match((await run({ action: "read", id: foreign }))[0], /override: autonomous.*pending, override/);
	const clear = { action: "update", id: foreign, supervision: "default" };
	await run(clear);
	assert.equal((await item(foreign)).supervision, undefined);
	await assert.rejects(run({ ...clear, supervision: "auto" }), /supervision/);
	const threadId = await mutateTask(store, id, root => ask(root, "Which target?", "question").id);
	const guidance = await mutateTask(store, id, root => ask(root, "Change policy?", "guidance_change").id);
	const pause = { action: "update", id: planned, assignedTo: "bakery", startPaused: true };
	await assert.rejects(add("Unassigned", { startPaused: true }), /new Bakery assignment/);
	await assert.rejects(run({ ...pause, assignedTo: "other" }), /new Bakery assignment/);
	await assert.rejects(run({ ...pause, id }), /new Bakery assignment/);
	await assert.rejects(run({ ...pause, startPaused: false }), /must be true/);
	const reply = { action: "reply", id, threadId, version: 1, text: "Linux" };
	const [read] = await run({ action: "read", id });
	assert.ok(read.includes(threadId) && read.includes("version: 1") && read.includes("Which target?"));
	await assert.rejects(run({ ...reply, threadId: guidance }), /human/);
	const message = { action: "message", id: other, text: "Verify Linux", needsReply: true };
	for (const op of [reply, message, clear, pause]) await assert.rejects(runBacklogOperations(store, [op], { ...ctx, interactive: false }), /interactive/);
	process.env[SUBAGENT_TOKEN_ENV] = "fixture";
	for (const op of [reply, message, clear, pause]) await assert.rejects(run(op), /interactive/);
	delete process.env[SUBAGENT_TOKEN_ENV];
	await Promise.all([run(reply), run({ action: "update", id, title: "New title" })]);
	const answered = await item(id);
	assert.equal(answered.title, "New title");
	assert.equal(answered.bakery?.threads?.[0].messages.at(-1)?.author, "session:interactive");
	await mutateTask(store, id, root => ask(root, "Which arch?", "question", threadId));
	await assert.rejects(run(reply), /stale/);
	await assert.rejects(run({ ...message, id, threadId: guidance }));
	const [sent] = await run(message);
	const chat = (await item(other)).bakery!.threads![0].id;
	assert.ok(sent.includes(chat));
	const followUp = { ...message, threadId: chat, text: "Include ARM", needsReply: false };
	await assert.rejects(runBacklogOperations(store, [followUp], { ...ctx, sessionId: "another" }));
	await assert.rejects(run({ ...reply, id: other, threadId: chat }));
	await run(followUp);
	const [request] = await run({ action: "read", id: other });
	assert.ok(request.includes(`awaiting ${other}`) && request.includes("session:interactive") && request.includes("Include ARM"));
	await mutateTask(store, other, (_, snapshot) => sendMessage(snapshot, other, "session:interactive", "Verified", chat));
	const [response] = await run({ action: "read", id: other, threadId: chat });
	assert.ok(response.includes(`${other} message: Verified`) && !response.includes(`awaiting ${other}`));

	process.env.BAKERY_ID = id;
	process.env.BAKERY_MODE = "task";
	process.env.BAKERY_SESSION = "worker";
	await assert.rejects(add("Stale", { parent: child }), /stale Bakery session/);
	await mutateTask(store, id, root => { root.bakery!.sessions = ["worker"]; });
	await assert.rejects(add("Override", { parent: id, supervision: "autonomous" }), /interactive/);
	await assert.rejects(run({ ...clear, id: child }), /interactive/);
	await assert.rejects(run(pause), /interactive/);
	const grandchild = await add("Grandchild", { parent: child });
	assert.equal((await item(grandchild)).supervision, "autonomous");
	assert.equal((await item(grandchild)).assignedTo, "other");
	await run({ action: "update", id: grandchild, parent: other }, { action: "append", id: child, text: "Progress" });
	assert.equal((await item(grandchild)).assignedTo, "other");
	assert.equal((await item(grandchild)).parent, other);
	assert.equal((await item(grandchild)).supervision, "autonomous");
	const update = { action: "update", id: child };
	const append = { action: "append", id, text: "Progress" };
	const delegate = { action: "update", id: planned, assignedTo: "bakery" };
	for (const denied of [
		...[child, other, nested, active, done].map(id => ({ ...delegate, id })),
		{ ...delegate, assignedTo: "other" }, { ...delegate, title: "Edit" }, { ...delegate, parent: other },
		{ ...delegate, id: nested, parent: id }, { ...delegate, dependsOn: [] }, { ...delegate, status: "in_progress" },
		{ action: "add", title: "Root" }, { action: "add", title: "Override", parent: id, assignedTo: "bakery" },
		{ action: "add", title: "Foreign grandchild", parent: other, repos: [elsewhere] },
		{ ...update, id: foreign, parent: other }, { ...update, id: planned, parent: foreign },
		{ action: "add", title: "Done", parent: id, status: "done" },
		{ ...update, id, title: "[non-code] Skip delivery" },
		{ ...update, parent: "" }, { ...update, parent: outside }, { ...update, id, parent: child },
		{ ...update, id: outside, parent: id }, { ...update, assignedTo: "" }, { ...update, repos: [cwd] },
		{ ...update, status: "done" }, { ...update, id, status: "dropped" }, { ...update, id: done, status: "open" },
		{ ...update, dependsOn: [outside] }, { ...append, id: outside }, { action: "delete", id: child }, { ...reply, version: 3 }, message,
	]) await assert.rejects(run(append, denied), /Bakery|outside/, JSON.stringify(denied));
	assert.equal((await item(id)).body, "");
	await mutateTask(store, id, root => { root.dependsOn = [other]; });
	await run(delegate, { ...delegate, id: foreign }, { ...delegate, id: multi });
	assert.equal((await item(foreign)).supervision, undefined);
	for (const target of [planned, foreign, multi]) assert.equal((await item(target)).assignedTo, "bakery");
	await mutateTask(store, foreign, task => {
		task.status = "in_review";
		task.bakery!.pullRequests = [{ repository: "org/repo", number: 1, url: "https://github.com/org/repo/pull/1" }];
	});
	await assert.rejects(run({ ...update, id: foreign, status: "dropped" }), /interactive/);
	await assert.rejects(run({ ...update, id, dependsOn: [] }), /outstanding assignment prerequisites/);
	await mutateTask(store, id, root => { delete root.dependsOn; });
	await assert.rejects(run({ ...update, id: grandchild, dependsOn: [id] }), /deadlock/);
	await assert.rejects(run({ ...update, dependsOn: [other] }, { ...update, id: grandchild, dependsOn: [child] }), /deadlock/);
	await assert.rejects(run({ ...update, dependsOn: [other] }, { ...update, parent: other }), /deadlock/);
	await assert.rejects(run({ ...update, dependsOn: [other] }, { ...update, id: other, status: "dropped" }), /prerequisite/);
	assert.equal((await item(child)).dependsOn, undefined);
	await run({ ...update, status: "dropped" });
	await assert.rejects(run({ ...update, id: other, dependsOn: [child] }), /dropped/);

	await mutateTask(store, grandchild, task => {
		task.status = "done";
		task.assignedTo = "bakery";
		task.bakery = { deliveries: [{ branch: `bakery-${grandchild}`, commit: "tip", repo: cwd, at: "now", summary: "result", validation: "tested" }] };
	});
	await assert.rejects(run({ action: "update", id: grandchild, parent: planned }), /handed-off subtree/);
	await assert.rejects(run({ action: "update", id: other, parent: active }), /handed-off subtree/);
	await run({ action: "update", id: other, parent: planned }); // Same delivery root and receipt owner.
	await mutateTask(store, id, root => { root.bakery!.reviewed = descriptionKey(root); });
	await run(append);
	process.env[SUBAGENT_TOKEN_ENV] = "fixture";
	await assert.rejects(run(append), /only list and read/);
	delete process.env[SUBAGENT_TOKEN_ENV];
	await run({ ...update, id, title: "Worker edit" });
	const edited = await item(id);
	assert.equal(edited.bakery?.reviewed, descriptionKey(edited));
	await assert.rejects(run({ ...reply, version: 3 }), /Bakery/);
	await mutateTask(store, id, root => { root.title = "External"; });
	await run(append, append);
	assert.equal((await item(id)).bakery?.reviewed, undefined);
	delete process.env.BAKERY_MODE;
	await run({ action: "read", id: outside });
	await assert.rejects(run(append), /only list and read/);
	process.env.BAKERY_MODE = "task";
	delete process.env.BAKERY_ID;
	await run({ action: "update", id: outside, repos: [elsewhere], assignedTo: "bakery" });
	await run({ action: "update", id: outside, assignedTo: "" });
	process.env.BAKERY_ID = id;
	await mutateTask(store, id, root => { delete root.assignedTo; });
	await assert.rejects(run({ ...append, id: other }), /Inactive/);
} finally {
	for (const key of ["BAKERY_ID", "BAKERY_MODE", "BAKERY_SESSION", SUBAGENT_TOKEN_ENV]) {
		if (env[key] === undefined) delete process.env[key];
		else process.env[key] = env[key];
	}
	rmSync(cwd, { recursive: true, force: true });
}
