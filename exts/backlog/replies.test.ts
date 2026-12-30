import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runBacklogOperations } from "./operations.ts";
import { watchReplies } from "./replies.ts";
import { BacklogStore, formatItem } from "./store.ts";
import { mutateTask } from "./task.ts";
import { ask, respond, sendMessage } from "./threads.ts";

const cwd = await mkdtemp(join(tmpdir(), "backlog-replies-"));
process.env.PI_CODING_AGENT_DIR = cwd;
const store = new BacklogStore(cwd);
const writer = new BacklogStore(cwd);
const id = "abc123";
const received: string[] = [];
let rows: string[] = [];
const pi = {
	events: { emit(_channel: string, value: string[]) { rows = value; } },
	sendMessage({ content }: { content: string }) { received.push(content); },
} as unknown as ExtensionAPI;
const watcher = watchReplies(pi, store, "sender");
const context = { cwd, interactive: true, sessionId: "sender", onRequest: watcher.add };
async function send(threadId?: string, needsReply?: boolean) {
	const [receipt] = await runBacklogOperations(store, [{ action: "message", id, text: "Update?", threadId, needsReply }], context);
	return /threadId: (\S+)/.exec(receipt!)![1]!;
}
const reply = (thread: string, text: string) => mutateTask(writer, id, (_, snapshot) =>
	sendMessage(snapshot, id, "session:sender", text, thread));
async function tick() {
	mock.timers.tick(3000);
	await setImmediate();
}

try {
	await store.commit(new Map([[id, formatItem({ id, title: "Build", assignedTo: "bakery", status: "open",
		created: "today", updated: "today", repos: [cwd], body: "" })]]), []);
	mock.timers.enable({ apis: ["setTimeout"] });
	const thread = await send();
	await reply(thread, "Unrequested");
	assert.deepEqual(rows, []);
	await assert.rejects(runBacklogOperations(store, [
		{ action: "message", id, text: "Request", needsReply: true }, { action: "read", id: "absent" },
	], context));
	assert.deepEqual(rows, []);
	await mutateTask(writer, id, item => { item.status = "in_review"; });
	await send(thread, true);
	await send(thread, true);
	await send(thread, false);
	await send(thread);
	assert.deepEqual(rows, ["Bakery · abc123 · Waiting for reply · Build"]);
	await mutateTask(writer, id, (item, snapshot) => {
		const question = ask(item, "Approve?", "question");
		respond(snapshot, id, question.id, 1, "human", "answer", "Inbox");
		const other = sendMessage(snapshot, "session:other", id, "Other?", undefined, true);
		sendMessage(snapshot, id, "session:other", "Unrelated", other.id);
	});
	await tick();
	assert.equal(received.length, 0);
	await reply(thread, "First");
	await send(thread, true);
	await reply(thread, "Second");
	await reply(thread, "Extra");
	await tick();
	assert.deepEqual(received.map(text => text.split("\n").at(-1)), ["First", "Second"]);
	assert.deepEqual(rows, []);
	await send(thread, true);
	await reply(thread, "Stale");
	mock.timers.tick(3000);
	watcher.close();
	const resumed = watchReplies(pi, store, "sender");
	await tick();
	assert.deepEqual(rows, []);
	assert.equal(received.length, 2);
	resumed.close();
} finally {
	watcher.close();
	mock.timers.reset();
	await rm(cwd, { recursive: true, force: true });
}
