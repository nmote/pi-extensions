import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BacklogStore, formatItem, timestamp, type BacklogItem, type StoreSnapshot } from "./store.ts";
import { acknowledge, briefing, mutateTask, steering } from "./task.ts";
import { ask, conversations, freshRecipients, messageText, pending, respond, sendMessage, suspend, takeUpdates, wakeReason } from "./threads.ts";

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
	const live = await reset(task(root), task(parent, root));
	const worker = live.items.get(root)!.item;
	const events = () => steering(worker, live);
	const receive = (receipt: string) => acknowledge(worker, live, receipt, "steer");
	const startup = briefing(worker, live);
	const chat = sendMessage(live, parent, root, "Identical");
	acknowledge(worker, live, startup.receipt);
	const [description, firstMessage] = events();
	worker.title = "New title";
	receive(description.receipt);
	assert.match(events()[0].text, /New title/);
	const inbox = ask(worker, "Which?", "question");
	respond(live, root, inbox.id, 1, "human", "answer", "First");
	ask(worker, "Next?", "question", inbox.id);
	respond(live, root, inbox.id, 3, "human", "answer", "Second");
	sendMessage(live, parent, root, "Identical", chat.id);
	const [current, a, b, answer1, answer2] = events();
	assert.equal(a.receipt, firstMessage.receipt);
	assert.notEqual(a.receipt, b.receipt);
	receive(b.receipt);
	receive(answer2.receipt);
	assert.equal(events().length, 5, "out-of-order acknowledgements cannot skip a cursor");
	receive(answer1.receipt);
	receive(current.receipt);
	receive(a.receipt);
	receive(a.receipt);
	const original = chat.messages[0];
	chat.messages[0] = { ...original, id: "replacement", text: "Rewritten" };
	receive(b.receipt);
	const fallback = events()[0];
	assert.match(fallback.text, /Full thread.*Rewritten/s);
	chat.messages[0].text = "Rewritten again";
	receive(fallback.receipt);
	assert.match(events()[0].text, /Rewritten again/);
	chat.messages[0] = original;
	chat.closedBy = parent;
	chat.closed = "Reparented";
	const remaining = events();
	assert.deepEqual(remaining.map(e => e.receipt), [b.receipt, remaining[1].receipt, answer2.receipt]);
	assert.match(remaining[1].text, /Reparented/);
	const restored = await reset(worker, live.items.get(parent)!.item);
	const resumedWorker = restored.items.get(root)!.item;
	const replay = briefing(resumedWorker, restored);
	assert.equal(replay.text.match(/Identical/g)?.length, 1);
	assert.match(replay.text, /Second/);
	assert.doesNotMatch(replay.text, /First/);
	for (const event of remaining) acknowledge(resumedWorker, restored, event.receipt, "steer");
	assert.equal(briefing(resumedWorker, restored).receipt, undefined);

	const s = await reset(task(root), task(parent, root), task(child, parent), task(other, root));
	const item = s.items.get(child)!.item;
	const thread = sendMessage(s, parent, child, "Choose?", undefined, true);
	const target = () => pending(s)[0]?.recipient;
	sendMessage(s, parent, child, "Details", thread.id);
	assert.equal(target(), child);
	assert.throws(() => sendMessage(s, root, child, "skip parent"));
	assert.throws(() => sendMessage(s, other, child, "sibling"));
	assert.throws(() => sendMessage(s, root, parent, "wrong pair", thread.id));
	assert.throws(() => respond(s, child, thread.id, 2, "human", "answer", "wrong tool"));
	assert.match(takeUpdates(s, child).join(), /Choose.*Details/s);
	assert.match(messageText(pending(s)[0]), /Deferred.*Choose.*Details/s);
	sendMessage(s, parent, child, "More context", thread.id);
	assert.match(takeUpdates(s, child).join(), /Context from bbbbbb .*Choose.*Unread: More context/s);
	assert.throws(() => suspend(s, child, "Only owe a reply"), /no outstanding/);
	sendMessage(s, child, parent, "A. Why?", thread.id, true);
	sendMessage(s, child, parent, "When?", thread.id, true);
	assert.equal(target(), parent);
	assert(suspend(s, child, "Need response"));
	sendMessage(s, parent, child, "Because", thread.id);
	assert.equal(target(), undefined);
	assert.deepEqual(freshRecipients(s), new Set([parent, child]), "sending does not consume unread messages");
	assert.equal(wakeReason(s, child), "question");
	assert.equal(conversations(s, parent)[0], thread);
	const guidance = ask(item, "Allow?", "guidance_change");
	assert.equal(target(), "human");
	for (const author of [parent, "session:interactive"]) {
		assert.throws(() => respond(s, child, guidance.id, 1, author, "answer", "yes"), /human/);
	}
	respond(s, child, guidance.id, 1, "human", "answer", "No");
	assert.equal(item.guidance, undefined);
	const updates = takeUpdates(s, child);
	assert.match(updates[0], /A\. Why\?.*When\?.*Unread: Because/s);
	assert.doesNotMatch(updates[0], /Choose|Details/);
	assert.match(updates[1], /Allow\?.*answered by human: No/s);
	item.bakery!.seenQuestions![0].head = "ambiguous";
	assert.match(takeUpdates(s, child).join(), /Full thread.*Choose.*Because/s);
	assert.equal(target(), undefined);

	await reset(task(root));
	const question = await mutateTask(store, root, (item) => ask(item, "Which?\n---\n\"", "question"));
	await mutateTask(store, root, (item) => { item.body = "edited"; });
	const answer = (version: number) => mutateTask(store, root, (_, s) =>
		respond(s, root, question.id, version, "session:interactive", "answer", "First"));
	const replies = await Promise.allSettled([answer(1), answer(1)]);
	assert.equal(replies.filter((r) => r.status === "fulfilled").length, 1);
	const initial = await mutateTask(store, root, (item, s) => {
		assert.equal(item.body, "edited");
		ask(item, "Independent?", "question");
		assert.equal(suspend(s, root, "Need either"), false);
		const update = briefing(item, s, "updates");
		assert.match(update.text, /Which\?\n---\n".*session:interactive: First/s);
		acknowledge(item, s, update.receipt, "updates");
		ask(item, question.messages[0].text, "question", question.id);
		assert.equal(suspend(s, root, "Need either"), true);
		return update;
	});
	assert.equal(wakeReason(await store.load(), root), undefined);
	await answer(3);
	await mutateTask(store, root, (item, s) => {
		assert.equal(wakeReason(s, root), "answer");
		const update = briefing(item, s, "updates");
		assert.equal(update.text, initial.text);
		assert.notEqual(update.receipt, initial.receipt);
		acknowledge(item, s, initial.receipt, "updates");
		acknowledge(item, s, update.receipt, "full");
		item.bakery!.recovery = { reason: "Resume work", seen: false };
		item.bakery!.wait!.reason = "Changed reason";
		assert.deepEqual(briefing(item, s, "updates"), update);
		acknowledge(item, s, update.receipt, "updates");
		assert.deepEqual(briefing(item, s, "updates"), { text: "" });
		const full = briefing(item, s);
		assert.match(full.text, /Resume work.*edited/s);
		acknowledge(item, s, full.receipt);
		assert.deepEqual(briefing(item, s), { text: "" });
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
	first.status = "in_progress";
	const owner = children.items.get(root)!.item;
	const revision = steering(owner, children).find(e => e.latest === "description")!;
	acknowledge(owner, children, revision.receipt, "steer");
	first.status = "dropped";
	assert.match(takeUpdates(children, root).join(), /dropped/, "a reopened child can be dropped again");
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
	const review = task(parent, root);
	review.status = "in_review";
	review.bakery = { deliveries: [delivery] };
	const reviewing = await reset({ ...task(root), dependsOn: [parent] }, review);
	const ownerInReview = reviewing.items.get(parent)!.item;
	assert.match(takeUpdates(reviewing, root).join(), /in_review:.*Summary: result/s);
	assert(suspend(reviewing, root, "Await completion"));
	assert.equal(wakeReason(reviewing, root), undefined);
	const steer = sendMessage(reviewing, root, parent, "Fix CI", undefined, true);
	assert.deepEqual(freshRecipients(reviewing), new Set([parent]));
	const requestReceipt = briefing(ownerInReview, reviewing).receipt;
	acknowledge(ownerInReview, reviewing, requestReceipt);
	assert.deepEqual(freshRecipients(reviewing), new Set());
	assert.equal(pending(reviewing)[0].recipient, parent);
	sendMessage(reviewing, parent, root, "Fixed", steer.id);
	steer.closedBy = root;
	steer.closed = "Root completed";
	assert(!freshRecipients(reviewing).has(parent), "closure alone cannot start review follow-up");
	delete ownerInReview.bakery!.seenQuestions;
	assert(freshRecipients(reviewing).has(parent), "closing before dispatch must preserve unread steering");
	takeUpdates(reviewing, parent);
	assert(!freshRecipients(reviewing).has(parent), "the closure receipt also covers the send");

	const blocked = task(root);
	blocked.dependsOn = [other];
	assert(suspend(await reset(blocked, task(other)), root, "Answered; prerequisite still pending"));

	const routing = await reset(task(root), task(parent, root), task(other, root));
	assert(suspend(routing, root, "Await a child"));
	const routed = sendMessage(routing, parent, root, "Release?", undefined, true);
	assert.equal(wakeReason(routing, root), "question");
	delete routing.items.get(root)!.item.bakery!.wait;
	assert.equal(suspend(routing, root, "Await sibling"), false);
	assert.match(takeUpdates(routing, root).join(), /Release\?/);
	assert(suspend(routing, root, "Await sibling"));
	const restart = await reset(...Array.from(routing.items.values(), entry => entry.item));
	assert.equal(wakeReason(restart, root), undefined);
	sendMessage(restart, root, parent, "Yes", routed.id);
	const followup = sendMessage(restart, parent, root, "When?", routed.id);
	assert.equal(wakeReason(restart, root), "question");
	const recipient = restart.items.get(root)!.item;
	const beforeClosure = briefing(recipient, restart);
	followup.closed = "Reparented";
	followup.closedBy = root;
	acknowledge(recipient, restart, beforeClosure.receipt);
	assert.match(takeUpdates(restart, root).join(), /Reparented.*When\?/s);

	const oldChild = task(child, parent);
	const questionMessage = { author: child, action: "ask" as const, at: timestamp(), text: "Choose?" };
	oldChild.bakery = { threads: [
		{ id: "history", kind: "question", messages: [questionMessage, { author: other, action: "answer", at: timestamp(), text: "Old reply" }] },
		{ id: "worker", kind: "question", messages: [questionMessage] },
		{ id: "inbox", kind: "question", messages: [questionMessage, { author: parent, action: "escalate", at: timestamp(), text: "Help" }] },
	] };
	const migrated = await reset({ ...task(parent), status: "in_review" }, oldChild);
	assert.deepEqual(pending(migrated).map(q => q.recipient), [parent, "human"]);
	assert(!freshRecipients(migrated).has(parent), "legacy asks are not steering");
	assert.equal(conversations(migrated, other)[0].id, "history");
	assert.throws(() => sendMessage(migrated, parent, child, "Not my thread", "history"));
	sendMessage(migrated, parent, child, "Yes", "worker");
	respond(migrated, child, "inbox", 2, "human", "answer", "No");
	const saved = await reset(...Array.from(migrated.items.values(), entry => entry.item));
	assert.deepEqual(pending(saved), []);
	const migratedUpdates = takeUpdates(saved, child);
	assert.match(migratedUpdates.join(), /Yes.*Choose\?.*answered by human: No/s);
	assert.doesNotMatch(migratedUpdates.find(text => text.includes("Old reply"))!, /Apply the decision/);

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
	const milestone = { ...delivery, commit: "a".repeat(40), integration: "Cherry-pick", recipient: root };
	const guidanceRequest = ask(supervisor, "Permit?", "guidance_change");
	assert(suspend(progress, root, "Need progress"));
	producer.bakery = { checkpoints: [{ ...milestone, recipient: "local" }] };
	assert.equal(wakeReason(progress, root), undefined);
	producer.bakery.checkpoints!.push(milestone);
	assert.equal(wakeReason(progress, root), "handoff");
	assert.equal(suspend(progress, root, "Race"), false);
	const preview = () => briefing(supervisor, progress, "updates").text;
	supervisor.bakery!.integrations = [{ child: parent, commit: milestone.commit, into: "combined" }];
	assert.match(preview(), /Already integrated into combined/);
	delete supervisor.bakery!.integrations;
	const checkpoint = steering(supervisor, progress).find(e => e.text.includes(milestone.commit))!;
	for (const text of [preview(), checkpoint.text]) {
		assert.match(text, /checkpoint \(not final\).*Commit: a{40}.*Summary: result.*id: "bbbbbb", section: "checkpoints".*delta/s);
		assert.doesNotMatch(text, /tested|Cherry-pick/);
	}
	acknowledge(supervisor, progress, checkpoint.receipt, "steer");
	assert.equal(supervisor.bakery!.seenCheckpoints![0].count, 2, "skip a checkpoint addressed elsewhere");
	assert.equal(pending(progress)[0].recipient, "human");
	assert(suspend(progress, root, "More progress"));
	producer.bakery.checkpoints![1].accepted = "integrated";
	assert.equal(wakeReason(progress, root), undefined);
	producer.bakery.checkpoints!.push({ ...milestone, commit: "second" }, { ...milestone, commit: "third" });
	respond(progress, root, guidanceRequest.id, 1, "human", "answer", "Denied");
	sendMessage(progress, parent, root, "FYI");
	producer.status = "done";
	producer.bakery.deliveries = [{ ...delivery, commit: "f".repeat(40) }];
	const finished = await reset(supervisor, producer);
	const terminal = finished.items.get(root)!.item;
	const receipt = steering(terminal, finished).find(e => e.latest === `child:${parent}`)!.receipt;
	finished.items.get(parent)!.item.bakery!.deliveries![0].cleanup = "released";
	const updatesAtFinish = briefing(terminal, finished, "updates").text;
	assert.match(updatesAtFinish, /Denied.*second.*third.*done:.*Commit: f{40}.*FYI/s);
	assert.match(updatesAtFinish, /Verify the outcome independently/, "not a Bakery child branch");
	acknowledge(terminal, finished, receipt, "steer");
	const remainingUpdates = takeUpdates(finished, root);
	assert.equal(remainingUpdates.length, 4);
	assert.doesNotMatch(remainingUpdates.join(), /done:/);
	assert.equal(wakeReason(finished, root), "question");
	assert.deepEqual(takeUpdates(finished, root), []);

	const investigation = task(parent, root);
	investigation.title = "[non-code] Investigate";
	investigation.status = "done";
	investigation.bakery = { deliveries: [{ repo: "/tmp/example", at: timestamp(), summary: "Try B", validation: "A failed", integration: "Detailed findings" }] };
	const findings = await reset(task(root), investigation);
	const notice = takeUpdates(findings, root).join();
	assert.match(notice, /Child bbbbbb done:.*Summary: Try B.*id: "bbbbbb", section: "deliveries".*do not integrate/s);
	assert.doesNotMatch(notice, /A failed|Detailed findings|Commit:/);

	const malformed = formatItem(first).replace(/^bakery: .*$/m, `bakery: ${JSON.stringify('{"sessions":["../elsewhere"]}')}`);
	await assert.rejects(store.commit(new Map([[parent, malformed]]), []), /bakery/);
	assert((await store.load()).items.has(root));
} finally {
	await rm(store.dir, { recursive: true, force: true });
}
