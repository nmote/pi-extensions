import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BacklogStore, formatItem, timestamp, type BacklogItem, type StoreSnapshot } from "./store.ts";
import { mutateTask } from "./task.ts";
import { ask, pending, respond, suspend, takeUpdates, wakeReason } from "./threads.ts";

const [root, parent, child, other] = ["aaaaaa", "bbbbbb", "cccccc", "dddddd"];
function task(id: string, parent?: string): BacklogItem {
	return {
		id, parent, status: "in_progress", assignedTo: "bakery", title: id, body: "original", repos: ["/tmp/example"],
		created: timestamp(), updated: timestamp(),
	};
}

const store = new BacklogStore(await mkdtemp(join(tmpdir(), "bakery-threads-")));
async function reset(...items: BacklogItem[]): Promise<StoreSnapshot> {
	const writes = new Map(items.map((item) => [item.id, formatItem(item)]));
	await store.commit(writes, [...(await store.load()).items.keys()].filter((id) => !writes.has(id)));
	return store.load();
}

try {
	const s = await reset(task(root), task(parent, root), task(child, parent), task(other, root));
	const item = s.items.get(child)!.item;
	const thread = ask(item, "Choose?", "question");
	const target = () => pending(s)[0]?.recipient;
	assert.equal(target(), parent);
	respond(s, child, thread.id, 1, parent, "escalate", "");
	assert.equal(target(), root);
	item.parent = other;
	assert.equal(target(), other);
	assert.throws(() => respond(s, child, thread.id, 2, root, "answer", "wrong route"));
	delete s.items.get(other)!.item.assignedTo;
	assert.equal(target(), "human");
	item.parent = parent;
	assert.equal(target(), root);
	respond(s, child, thread.id, 2, root, "answer", "A");
	assert.equal(ask(item, "Why?", "question", thread.id), thread);
	assert.equal(target(), parent);
	assert.throws(() => respond(s, child, thread.id, 1, parent, "answer", "stale"));
	respond(s, child, thread.id, 4, parent, "answer", "Because");
	assert.equal(takeUpdates(s, child).length, 2);
	const guidance = ask(item, "Allow?", "guidance_change");
	assert.equal(target(), "human");
	for (const author of [parent, "session:interactive"]) {
		assert.throws(() => respond(s, child, guidance.id, 1, author, "answer", "yes"), /human/);
	}
	respond(s, child, guidance.id, 1, "human", "answer", "No");
	assert.equal(item.guidance, undefined);
	assert.equal(target(), undefined);

	await reset(task(root));
	const question = await mutateTask(store, root, (item) => ask(item, "Which?\n---\n\"", "question"));
	await mutateTask(store, root, (item) => { item.body = "edited"; });
	const answer = (version: number) => mutateTask(store, root, (_, s) =>
		respond(s, root, question.id, version, "session:interactive", "answer", "First"));
	const replies = await Promise.allSettled([answer(1), answer(1)]);
	assert.equal(replies.filter((r) => r.status === "fulfilled").length, 1);
	await mutateTask(store, root, (item, s) => {
		assert.equal(item.body, "edited");
		ask(item, "Independent?", "question");
		assert.equal(suspend(s, root, "Need either"), false);
		assert.match(takeUpdates(s, root).join(), /session:interactive: First/);
		ask(item, "Second?", "question", question.id);
		assert.equal(suspend(s, root, "Need either"), true);
	});
	assert.equal(wakeReason(await store.load(), root), undefined);
	await answer(3);
	await mutateTask(store, root, (_, s) => {
		assert.equal(wakeReason(s, root), "answer");
		assert.equal(takeUpdates(s, root).length, 1);
	});
	const resumed = await store.load();
	assert.equal(wakeReason(resumed, root), "answer");
	assert.deepEqual(takeUpdates(resumed, root), []);

	const children = await reset(task(root), task(parent, root), task(other, root));
	const first = children.items.get(parent)!.item;
	assert.throws(() => suspend(children, root, " \t"), /reason/);
	first.status = "dropped";
	assert.equal(suspend(children, root, "Need a result"), false);
	assert.match(takeUpdates(children, root).join(), /dropped/);
	assert.equal(suspend(children, root, "Need another"), true);
	assert.equal(wakeReason(children, root), undefined);
	delete children.items.get(other)!.item.parent;
	assert.equal(wakeReason(children, root), "exhausted");
	first.status = "done";
	const delivery = { summary: "result", validation: "tested", branch: "work", commit: "abc", repo: "/tmp/example", at: timestamp() };
	first.bakery = { sessions: ["worker-1"], reviewed: "b", deliveries: [delivery] };
	const persisted = await reset(first, children.items.get(root)!.item);
	assert.deepEqual(persisted.items.get(parent)!.item.bakery, first.bakery);
	assert.match(takeUpdates(persisted, root).join(), /abc/);
	assert.deepEqual(takeUpdates(persisted, root), []);
	assert.throws(() => suspend(persisted, root, "none"), /no outstanding/);
	const blocked = task(root);
	blocked.dependsOn = [other];
	assert(suspend(await reset(blocked, task(other)), root, "Answered; prerequisite still pending"));

	const routing = await reset(task(root), task(parent, root), task(other, root));
	assert(suspend(routing, root, "Await a child"));
	const routed = ask(routing.items.get(parent)!.item, "Release?", "question");
	assert.equal(wakeReason(routing, root), "question");
	delete routing.items.get(root)!.item.bakery!.wait;
	assert.equal(suspend(routing, root, "Await sibling"), false);
	assert.match(takeUpdates(routing, root).join(), /Release\?/);
	assert(suspend(routing, root, "Await sibling"));
	const restart = await reset(...Array.from(routing.items.values(), entry => entry.item));
	assert.equal(wakeReason(restart, root), undefined);
	respond(restart, parent, routed.id, 1, root, "answer", "Yes");
	ask(restart.items.get(parent)!.item, "When?", "question", routed.id);
	assert.equal(wakeReason(restart, root), "question");
	assert.match(takeUpdates(restart, root).join(), /When\?/);

	const legacy = task(root);
	legacy.bakery = { wait: { reason: "Decision", until: "question_answered" } };
	const oldWait = await reset(legacy, task(parent, root));
	assert.equal(wakeReason(oldWait, root), undefined, "an unfinished child still provides a wake source");
	oldWait.items.get(parent)!.item.status = "dropped";
	assert.equal(wakeReason(oldWait, root), "handoff");
	legacy.bakery.wait = { reason: "Result", until: "child_completed", ready: true };
	assert.equal(wakeReason(await reset(legacy, task(parent, root)), root), "handoff");

	const progress = await reset(task(root), task(parent, root));
	const supervisor = progress.items.get(root)!.item;
	const producer = progress.items.get(parent)!.item;
	const milestone = { ...delivery, integration: "Cherry-pick", recipient: root };
	const guidanceRequest = ask(supervisor, "Permit?", "guidance_change");
	assert(suspend(progress, root, "Need progress"));
	producer.bakery = { checkpoints: [{ ...milestone, recipient: "local" }] };
	assert.equal(wakeReason(progress, root), undefined);
	producer.bakery.checkpoints!.push(milestone);
	assert.equal(wakeReason(progress, root), "handoff");
	assert.equal(suspend(progress, root, "Race"), false);
	assert.match(takeUpdates(progress, root).join(), /checkpoint.*\n.*abc/);
	assert.equal(pending(progress)[0].recipient, "human");
	assert(suspend(progress, root, "More progress"));
	producer.bakery.checkpoints![1].accepted = "integrated";
	assert.equal(wakeReason(progress, root), undefined);
	producer.bakery.checkpoints!.push({ ...milestone, commit: "second" }, { ...milestone, commit: "third" });
	respond(progress, root, guidanceRequest.id, 1, "human", "answer", "Denied");
	producer.status = "done";
	producer.bakery.deliveries = [{ ...delivery, commit: "final" }];
	const finished = await reset(supervisor, producer);
	const events = takeUpdates(finished, root);
	assert.equal(events.length, 4);
	assert.match(events.join(), /Denied.*second.*third.*final/s);
	assert.equal(wakeReason(finished, root), "handoff");
	assert.deepEqual(takeUpdates(finished, root), []);

	const malformed = formatItem(first).replace(/^bakery: .*$/m, `bakery: ${JSON.stringify('{"sessions":["../elsewhere"]}')}`);
	await store.commit(new Map([[parent, malformed]]), []);
	const loaded = await store.load();
	assert.match(loaded.errors.get(parent)!, /bakery/);
	assert(loaded.items.has(root));
} finally {
	await rm(store.dir, { recursive: true, force: true });
}
