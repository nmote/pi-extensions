import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BacklogStore, formatItem, timestamp, type BacklogItem } from "../backlog/store.ts";
import { descriptionKey, mutateTask } from "../backlog/task.ts";
import { ask, respond } from "../backlog/threads.ts";
import bakery from "./index.ts";

const cwd = await realpath(await mkdtemp(join(tmpdir(), "bakery-actions-")));
const store = new BacklogStore(join(cwd, "backlog"));
const id = "abc123";
const child = "def456";
const session = "test-session";
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org",
	"-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8" }).trim();
const read = async () => (await store.load()).items.get(id)!.item;
const input = { summary: "Result", validation: "Test passed", integration: "Review locally" };

function worker(mode: "task" | "answer") {
	Object.assign(process.env, { BAKERY_ID: id, BAKERY_SESSION: session, BAKERY_MODE: mode, BAKERY_ROOT: cwd, PI_BACKLOG_DIR: store.dir });
	const tools = new Map<string, any>();
	const notices: string[] = [];
	let busy = false;
	bakery({
		on() {},
		events: { on(_name: string, probe: (fn: () => boolean) => void) { probe(() => busy); } },
		registerTool(tool: { name: string }) { tools.set(tool.name, tool); },
	} as unknown as ExtensionAPI);
	const ctx = {
		cwd, hasPendingMessages: () => false, sessionManager: { getBranch: () => [] },
		ui: { notify(text: string) { notices.push(JSON.parse(text.slice("bakery:".length)).type); } },
	};
	return { notices, tools, setBusy(value: boolean) { busy = value; },
		call: (name: string, params: object) => tools.get(name).execute("call", params, undefined, undefined, ctx) };
}

try {
	process.env.PI_CODING_AGENT_DIR = store.dir;
	process.env.BAKERY_DELIVERY = "branch";
	git("init", "-q", "-b", "main");
	await writeFile(join(cwd, ".gitignore"), "backlog/\n");
	git("add", ".gitignore");
	git("commit", "-qm", "Base");
	const base = git("rev-parse", "HEAD");
	const item: BacklogItem = {
		id, title: "Implement result", body: "", status: "in_progress", assignedTo: "bakery", repos: [cwd],
		created: timestamp(), updated: timestamp(), bakery: { base, branch: "feature", sessions: [session] },
	};
	item.bakery!.reviewed = descriptionKey(item);
	item.parent = "abcdef";
	await store.commit(new Map([[id, formatItem(item)], [item.parent, formatItem({ ...item, id: item.parent, parent: undefined, bakery: undefined })]]), []);
	await writeFile(join(store.dir, "bakery.json"), JSON.stringify({ repositories: { [cwd]: { delivery: "pr" } } }));
	const task = worker("task");
	const deliver = () => task.call("finish", input);
	await assert.rejects(deliver(), /task branch/);
	git("switch", "-qc", "feature");
	git("commit", "--allow-empty", "-qm", "Empty");
	await assert.rejects(deliver(), /No committed changes/);
	await writeFile(join(cwd, "result"), "delivery");
	await assert.rejects(deliver(), /not clean/);
	git("add", "result");
	git("commit", "-qm", "Deliver");
	await assert.rejects(task.call("finish", { ...input, validation: " " }), /evidence/);
	await store.commit(new Map([[child, formatItem({ ...item, id: child, parent: id, bakery: undefined })]]), []);
	await assert.rejects(deliver(), /Unfinished child/);
	await mutateTask(store, id, item => { item.dependsOn = [child]; });
	await assert.rejects(deliver(), /Depends on/);
	await mutateTask(store, child, item => { item.status = "done"; });
	assert.equal((await deliver()).terminate, false, "must see the new child result first");
	assert.deepEqual(task.notices, []);
	assert.equal((await deliver()).terminate, true);
	assert.deepEqual(task.notices, ["finished"]);
	const done = await read();
	assert.equal(done.status, "done");
	assert.equal(done.bakery?.deliveries?.[0].commit, git("rev-parse", "HEAD"));
	assert.equal(git("rev-parse", "main"), base);

	delete item.parent;
	await store.commit(new Map([[id, formatItem(item)]]), [child, "abcdef"]);
	const next = worker("task");
	const wait = () => next.call("suspend", { until: "question_answered", reason: "Decision" });
	await next.call("ask", { question: "Which?" });
	await assert.rejects(next.call("finish", input), /Outstanding questions/);
	const thread = (await read()).bakery!.threads![0].id;
	await mutateTask(store, id, (_, snapshot) => respond(snapshot, id, thread, 1, "human", "answer", "First"));
	const raced = await wait();
	assert.equal(raced.terminate, false);
	assert.match(raced.content[0].text, /First/);
	await next.call("ask", { question: "Why?", thread });
	next.setBusy(true);
	await assert.rejects(wait(), /background work/);
	next.setBusy(false);
	assert.deepEqual(next.notices, []);
	await wait();
	assert.deepEqual(next.notices, ["suspended"]);
	const prior = (await read()).bakery!.wait;
	assert.equal(prior?.until, "question_answered");

	await store.commit(new Map([[child, formatItem({ ...item, id: child, parent: id, bakery: undefined })]]), []);
	const questions = await mutateTask(store, child, item => [ask(item, "How?", "question"), ask(item, "When?", "question")]);
	const supervisor = worker("answer");
	assert.deepEqual([...supervisor.tools.keys()], ["answer", "escalate"]);
	await supervisor.call("escalate", { origin: child, thread: questions[0].id, version: 1 });
	assert.deepEqual(supervisor.notices, []);
	const answer = () => supervisor.call("answer", { origin: child, thread: questions[1].id, version: 1, text: "Today" });
	await mutateTask(store, id, item => { delete item.assignedTo; });
	await assert.rejects(answer(), /assignment/);
	await mutateTask(store, id, item => { item.assignedTo = "bakery"; });
	await answer();
	assert.deepEqual(supervisor.notices, ["answered"]);
	assert.deepEqual((await read()).bakery?.wait, prior);

	await store.commit(new Map([[id, formatItem({ ...item, title: "[non-code] Investigation only" })]]), [child]);
	process.env.BAKERY_DELIVERY = "findings";
	const investigation = worker("task");
	await assert.rejects(investigation.call("finish", input), /external description/);
	await mutateTask(store, id, item => { item.bakery!.reviewed = descriptionKey(item); });
	await investigation.call("finish", input);
	assert.equal((await read()).bakery?.deliveries?.[0].commit, undefined);
} finally {
	await rm(cwd, { recursive: true, force: true });
}
