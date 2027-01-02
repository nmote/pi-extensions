import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordCosts } from "../exts/backlog/costs.ts";
import { runBacklogOperations } from "../exts/backlog/operations.ts";
import { BacklogStore, formatItem, type BacklogItem } from "../exts/backlog/store.ts";
import { acknowledge, briefing, mutateTask } from "../exts/backlog/task.ts";
import { ask, respond, sendMessage, suspend } from "../exts/backlog/threads.ts";
import { assignment as dispatch } from "./prompt.ts";
import { maintain } from "../exts/bakery/supervision.ts";
import { activity, Bakery, endSession, schedulerSnapshot, startSession } from "./app.ts";
import { deliveryMode, type Run, schedule } from "./model.ts";

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "bakery-monitor-")));
const store = new BacklogStore(join(cwd, "backlog"));
const id = "aaaaaa", child = "bbbbbb", other = "cccccc";
const worker = "session";
const session = (session: string): Run => ({ id, session, started: 0, tokens: 0, activity: [] });
const transcript = session("transcript");
const assignment = "Assignment: " + "a".repeat(2500);
const steering = "Update: " + "b".repeat(2500);
activity(transcript, { type: "message_end", message: { role: "user", content: assignment } });
activity(transcript, { type: "message_end", message: { role: "user", content: [{ text: steering }] } });
activity(transcript, { assistantMessageEvent: { type: "text_start" } });
for (const delta of ["Beginning", "c".repeat(9000), "End"]) {
	activity(transcript, { assistantMessageEvent: { type: "text_delta", delta } });
}
assert.deepEqual(transcript.activity, [
	{ kind: "bakery", text: assignment }, { kind: "bakery", text: steering },
	{ kind: "assistant", text: "Beginning" + "c".repeat(9000) + "End" },
]);

const waiting = session("waiting");
waiting.suspended = true;
waiting.activity = Array.from({ length: 200 }, (_, i) => ({ kind: "assistant", text: String(i) }));
let recent = endSession([], waiting, 1000);
for (let i = 0; i < 21; i++) recent = endSession(recent, session(String(i)), 2000 + i);
assert.equal(recent.length, 21);
assert.equal(recent[0].session, "20");
assert.equal(recent[19].session, "1");
const resumed = { ...session("waiting"), started: 9000 };
startSession(recent, resumed, "waiting");
assert.equal(recent.length, 20);
assert.equal(resumed.priorMs, 1000);
assert.equal(resumed.activity.length, 200);
assert.equal(resumed.activity[0].text, "2");
assert.equal(resumed.discarded, 2);

const held = new Map<string, string>();
const next = async () => schedule(await store.load(), held).candidates[0];
try {
	const item: BacklogItem = { id, title: "Parent", repos: [cwd], created: "1", updated: "1", body: "", assignedTo: "bakery",
		status: "in_progress", bakery: { sessions: [worker] } };
	await store.commit(new Map([
		[id, formatItem(item)], [child, formatItem({ ...item, id: child, parent: id, created: "2", status: "open" })],
		[other, formatItem({ ...item, id: other, created: "3", status: "open" })],
	]), []);
	process.env.PI_CODING_AGENT_DIR = cwd;
	const config = (delivery: string) => writeFileSync(join(cwd, "bakery.json"), JSON.stringify({ repositories: { [cwd]: { delivery } } }));
	assert.equal(await next(), undefined);
	config("pr");
	assert.deepEqual(await next(), { id: child });
	held.set(child, "failed");
	assert.deepEqual(await next(), { id });
	held.clear();
	const review = await store.load();
	const owner = review.items.get(id)!.item;
	owner.status = "in_review";
	owner.bakery!.pullRequests = [{ repository: "org/repo", number: 1, url: "https://github.com/org/repo/pull/1" }];
	review.items.get(other)!.item.dependsOn = [id];
	review.items.get(child)!.item.status = "done";
	const readyForReview = () => schedule(review, held).candidates.map(candidate => candidate.id);
	assert.deepEqual(readyForReview(), [other], "child delivery does not wake a resting owner");
	owner.bakery!.seenChildren = [{ id: child, status: "in_review", deliveries: 1 }];
	assert(readyForReview().includes(id), "completion wakes a legacy review parent without a wait");
	delete owner.bakery!.seenChildren;
	sendMessage(review, "session:interactive", id, "Fix CI");
	assert.deepEqual(readyForReview(), [id, other]);
	owner.bakery!.followUp = true;
	acknowledge(owner, review, briefing(owner, review).receipt);
	assert.deepEqual(readyForReview(), [id, other], "follow-up survives receipt and restart");
	owner.bakery!.pausedAt = owner.updated;
	assert.deepEqual(readyForReview(), [other]);
	delete owner.bakery!.pausedAt;
	config("local");
	assert.match(schedule(review, held).blockers.get(id)!, /authority changed/);
	const available = await store.load();
	const expected = schedule(available, held).candidates;
	available.blocked = new Map([[child, "synthetic conflict"]]);
	const filtered = schedule(available, held);
	assert.deepEqual(new Set(filtered.candidates.map(candidate => candidate.id)),
		new Set(expected.filter(candidate => candidate.id !== child).map(candidate => candidate.id)));
	assert.equal(filtered.blockers.get(child), "synthetic conflict");
	assert(filtered.candidates.some(candidate => candidate.id === other), "unrelated work remains eligible");
	await mutateTask(store, child, item => { item.repos = [join(cwd, "unknown")]; });
	assert.equal((await next())?.id, id, "a missing child policy does not stall eligible work");
	const cross = await store.load();
	const middleRepo = cross.items.get(child)!.item.repos[0];
	const returning = cross.items.get(other)!.item;
	returning.parent = child;
	assert.equal(deliveryMode(cross, returning), "local", "A → B → A creates a second A delivery root");
	writeFileSync(join(cwd, "bakery.json"), JSON.stringify({ repositories: {
		[cwd]: { delivery: "local" }, [middleRepo]: { delivery: "invalid" },
	} }));
	const invalid = schedule(cross, held);
	assert(!invalid.candidates.some(candidate => candidate.id === child));
	assert([...invalid.policyWarnings].some(warning => warning.includes(middleRepo)));
	config("local");
	await mutateTask(store, child, item => { item.repos = [cwd]; });
	assert.deepEqual(await next(), { id: child });
	await mutateTask(store, id, (parent, snapshot) => {
		parent.dependsOn = [other];
		assert(suspend(snapshot, id, "Need branch"));
	});
	const thread = await mutateTask(store, child, (_, snapshot) => {
		const question = sendMessage(snapshot, child, id, "Which architecture?", undefined, true);
		suspend(snapshot, child, "Need decision");
		return question.id;
	});
	assert.deepEqual(schedule(await store.load(), held).candidates, [{ id }, { id: other }]);
	assert.deepEqual(schedule(await store.load(), held, [child]).candidates[0], { id });
	held.set(id, "failed");
	assert.equal((await next())?.id, other);
	held.clear();
	delete process.env.BAKERY_ID;
	const queue = new BacklogStore(join(cwd, "queue"));
	const interactive = { cwd, interactive: true, sessionId: "human" };
	const assignment = { assignedTo: "bakery", startPaused: true };
	const [created, planned] = await runBacklogOperations(queue, [
		{ action: "add", title: "Held", ...assignment },
		{ action: "add", title: "Plan" },
	], interactive);
	const firstId = created.split(" ")[1], secondId = planned.split(" ")[1];
	await runBacklogOperations(queue, [{ action: "update", id: secondId, ...assignment }], interactive);
	const queuedItems = await queue.load();
	for (const key of [firstId, secondId]) {
		const task = queuedItems.items.get(key)!.item;
		assert.equal(task.bakery?.pausedAt, task.updated);
	}
	assert.deepEqual(schedule(queuedItems, held).candidates, []);
	await new Bakery(queue).setPaused(secondId, false);
	assert.deepEqual(schedule(await queue.load(), held).candidates, [{ id: secondId }]);

	const dashboard = new Bakery(store);
	await dashboard.setPaused(id, true);
	assert.deepEqual(schedule(await store.load(), held).candidates, [{ id: other }], "even supervisor replies wait");
	await dashboard.setPaused(child, true);
	await mutateTask(store, id, (parent, snapshot) => {
		delete parent.bakery!.wait;
		acknowledge(parent, snapshot, briefing(parent, snapshot).receipt);
		assert(suspend(snapshot, id, "Need branch"));
	});
	await mutateTask(store, child, (_, snapshot) => sendMessage(snapshot, id, child, "arm64", thread));
	await dashboard.setPaused(id, false);
	await runBacklogOperations(store, [{ action: "update", id: child, assignedTo: "" }], { cwd });
	await runBacklogOperations(store, [{ action: "update", id: child, assignedTo: "bakery" }], { cwd });
	const restarted = new Bakery(store);
	restarted.retry(child);
	const paused = await store.load();
	const briefingBefore = await mutateTask(store, id, briefing);
	await recordCosts(store, worker, [{ entry: "usage", item: child, cost: 1 }]);
	assert.deepEqual(await store.load(), paused, "accounting preserves revisions, waits and scheduler inputs");
	assert.deepEqual(await mutateTask(store, id, briefing), briefingBefore);
	assert.equal(paused.items.get(id)!.item.bakery?.wait?.reason, "Need branch");
	assert.equal(paused.items.get(child)!.item.bakery?.wait?.reason, "Need decision");
	assert.deepEqual(schedule(paused, held).candidates.map(c => c.id), [id, other], "loss of assignment wakes the counterpart");
	await restarted.setPaused(child, false);
	assert.deepEqual(schedule(await store.load(), held).candidates.map(c => c.id), [id, child, other]);
	assert.deepEqual(schedule(await store.load(), held, [id]).candidates.map(c => c.id), [child, other]);
	const queued = await mutateTask(store, child, briefing);
	assert.match(queued.text, /arm64/);
	await mutateTask(store, child, (item, snapshot) => acknowledge(item, snapshot, "stale prompt"));
	assert.deepEqual(await mutateTask(store, child, briefing), queued, "queued but interrupted answers replay on restart");
	await mutateTask(store, child, (item, snapshot) => acknowledge(item, snapshot, queued.receipt));
	assert.equal((await mutateTask(store, child, briefing)).text, "");
	await mutateTask(store, id, parent => { delete parent.dependsOn; delete parent.bakery!.wait; });
	const edit = (title: string) => runBacklogOperations(store, [{ action: "update", id, title }], { cwd });
	Object.assign(process.env, { BAKERY_ID: id, BAKERY_MODE: "task", BAKERY_SESSION: worker });
	const pending = () => mutateTask(store, id, briefing);
	const initial = await pending();
	await mutateTask(store, id, (item, snapshot) => acknowledge(item, snapshot, initial.receipt));
	await edit("Progress");
	assert.equal((await pending()).text, "");
	delete process.env.BAKERY_ID;
	await edit("Human input");
	process.env.BAKERY_ID = id;
	await edit("Progress");
	const revised = await pending();
	assert.match(revised.text, /external edits/);
	const edited = await store.load();
	const resumed = dispatch(edited.items.get(id)!.item, edited, revised, "local", "continue", { reason: "Await child", wake: "exhausted" });
	assert.match(resumed, /wait ended.*Await child.*external edits/s);
	await mutateTask(store, id, (item, snapshot) => acknowledge(item, snapshot, revised.receipt));
	await mutateTask(store, id, parent => { parent.guidance = "Policy only"; });
	assert.equal((await pending()).text, "");

	const nested = await store.load();
	const root = nested.items.get(id)!.item;
	const middle = nested.items.get(child)!.item;
	const leaf = nested.items.get(other)!.item;
	leaf.parent = child;
	const decision = ask(root, "Which branch?", "question");
	assert(suspend(nested, id, "Waiting for middle or decision"));
	assert(suspend(nested, child, "Waiting for leaf"));
	const ready = (...active: string[]) => schedule(nested, held, active).candidates.map(c => c.id);
	respond(nested, id, decision.id, 1, "human", "answer", "main");
	assert.deepEqual(ready(), [other, id], "an answer alone does not outrank a ready descendant");
	held.set(other, "failed");
	assert.deepEqual(ready(), [id], "the answer wakes the parent with an unfinished child");
	held.clear();
	leaf.parent = id;
	middle.status = "done";
	assert.deepEqual(ready(), [id, other], "a simultaneous child completion outranks a ready sibling");
	middle.status = "in_progress";
	leaf.parent = child;
	const checkpoint = { summary: "Ready", validation: "Tested", integration: "Pick", repo: cwd, branch: "work", commit: "abc", at: "4" };
	middle.bakery!.checkpoints = [{ ...checkpoint, recipient: id }];
	leaf.bakery = { checkpoints: [{ ...checkpoint, recipient: child }] };
	assert.deepEqual(ready(other), [id, child]);
	assert.deepEqual(ready(), [id, child, other]);
	delete root.bakery!.wait;
	assert.deepEqual(ready(), [id, child, other], "unacknowledged checkpoint survives interrupted startup");
	acknowledge(root, nested, briefing(root, nested).receipt);
	assert.deepEqual(ready(id), [child, other]);
	assert.deepEqual(ready(), [child, other, id]);
	delete middle.bakery!.wait;
	acknowledge(middle, nested, briefing(middle, nested).receipt);
	assert.deepEqual(ready(), [other, child, id]);
	sendMessage(nested, other, child, "Which interface?", undefined, true);
	assert.deepEqual(schedule(nested, held).candidates, [
		{ id: child }, { id: other }, { id },
	]);
	assert.deepEqual(ready(child), [other, id], "a running supervisor receives updates in place");

	// The supervisor and child owe each other replies on separate threads.
	sendMessage(nested, child, id, "Which interface?", undefined, true);
	sendMessage(nested, id, child, "Send a prototype", undefined, true);
	acknowledge(middle, nested, briefing(middle, nested).receipt);
	assert(suspend(nested, other, "Need interface"));
	acknowledge(root, nested, briefing(root, nested).receipt);
	const escape: BacklogItem = { ...leaf, id: "dddddd", parent: id, bakery: undefined };
	nested.items.set(escape.id, { item: escape, revision: "" });
	assert(suspend(nested, child, "Need leaf"));
	assert(suspend(nested, id, "Await another handoff"));
	middle.dependsOn = [other];
	assert.deepEqual(ready(id), [escape.id], "the running parent's reply can unblock independent work");
	delete middle.dependsOn;
	assert.deepEqual(ready(), [escape.id]);
	const outside = { ...escape, id: "eeeeee", parent: undefined };
	nested.items.set(outside.id, { item: outside, revision: "" });
	root.parent = outside.id;
	assert(suspend(nested, outside.id, "Await subtree"));
	escape.dependsOn = [child, "ffffff"];
	nested.items.set("ffffff", { item: { ...outside, id: "ffffff", bakery: undefined }, revision: "" });
	const recovery = schedule(nested, held).candidates[0];
	assert.equal(recovery.id, id, "wake the highest participant, not the downstream waiter");
	assert.match(recovery.recovery!, /aaaaaa needs answer .* from bbbbbb.*bbbbbb needs answer .* from aaaaaa.*cccccc needs answer .* from bbbbbb.*dddddd requires bbbbbb/);
	assert.deepEqual(ready(other), ["ffffff"], "a running worker can still progress");
	held.set(child, "failed");
	assert.deepEqual(ready(), ["ffffff"]);
	held.clear();
	escape.bakery = { pausedAt: "1" };
	assert.deepEqual(ready(), ["ffffff"]);
	delete escape.bakery;
	root.bakery!.recovery = { reason: recovery.recovery!, seen: false };
	assert.deepEqual(schedule(nested, held).candidates[0], recovery, "interrupted recovery replays until delivered");
	acknowledge(root, nested, briefing(root, nested).receipt);
	assert.match(schedule(nested, held).blockers.get(id)!, /Human intervention/);
	delete root.bakery!.recovery;
	nested.items.delete(outside.id);
	delete root.parent;
	ask(root, "Permission?", "guidance_change");
	assert.deepEqual(ready(), ["ffffff"], "human input breaks the cycle");

	config("pr");
	const timers = new BacklogStore(join(cwd, "timers"));
	const pullRequests = [1, 2].map(number => ({ repository: "org/repo", number, url: `https://github.com/org/repo/pull/${number}` }));
	const supervision = pullRequests.map(({ url }, i) => ({ url, deadline: 100 + i }));
	await timers.commit(new Map([[id, formatItem({ ...item, status: "in_review", bakery: { pullRequests, supervision, wait: { reason: "CI", review: true } } })]]), []);
	assert.deepEqual(schedule(await schedulerSnapshot(timers, 99), held).candidates, []);
	const due = await schedulerSnapshot(new BacklogStore(timers.dir), 100);
	assert.equal(schedule(due, held).candidates[0].id, id);
	const waitingOwner = due.items.get(id)!.item;
	waitingOwner.dependsOn = [other];
	assert.deepEqual(schedule(due, held).candidates, [], "PR updates don't bypass prerequisites");
	delete waitingOwner.dependsOn;
	const update = briefing(waitingOwner, due);
	assert.match(update.text, /pull\/1.*stack CI wait expired/);
	assert.doesNotMatch(update.text, /pull\/2/);
	await mutateTask(timers, id, (item, snapshot) => acknowledge(item, snapshot, update.receipt));
	const later = await schedulerSnapshot(new BacklogStore(timers.dir), 200);
	const replay = briefing(later.items.get(id)!.item, later);
	assert.match(replay.text, /pull\/2.*stack CI wait expired/);
	assert.doesNotMatch(replay.text, /pull\/1/);

	const minute = 60_000, hour = 60 * minute;
	await mutateTask(timers, id, (owner, snapshot) => {
		acknowledge(owner, snapshot, replay.receipt);
		for (const pr of owner.bakery!.supervision!) maintain(pr, snapshot, { pr: pr.url, mergeHold: "check release" }, 0);
		owner.bakery!.wait = { reason: "release", review: true };
	});
	const restart = (now: number) => schedulerSnapshot(new BacklogStore(timers.dir), now);
	assert.deepEqual(schedule(await restart(10 * minute - 1), held).candidates, []);
	const both = await restart(10 * minute);
	assert.deepEqual(schedule(both, held).candidates.map(c => c.id), [id]);
	const dueOwner = both.items.get(id)!.item;
	dueOwner.bakery!.pausedAt = "1";
	assert.deepEqual(schedule(both, held).candidates, []);
	delete dueOwner.bakery!.pausedAt;
	const checks = briefing(dueOwner, both);
	assert.equal(checks.text.match(/merge hold verification due/g)?.length, 2);
	const repeated = await restart(11 * minute);
	assert.equal(briefing(repeated.items.get(id)!.item, repeated).receipt, checks.receipt);
	await mutateTask(timers, id, (owner, snapshot) => acknowledge(owner, snapshot, checks.receipt));
	const checked = await restart(hour);
	const [first, second] = checked.items.get(id)!.item.bakery!.supervision!;
	assert.equal(first.pending, undefined);
	assert.deepEqual(first.mergeHold, { reason: "check release", since: 0, nextCheck: 10 * minute, notified: true });
	maintain(first, checked, { pr: first.url, mergeHold: "check package" }, hour);
	assert.deepEqual(first.mergeHold, { reason: "check package", since: 0, lastAttempt: hour, nextCheck: 2 * hour });
	maintain(first, checked, { pr: first.url, mergeHold: "check package" }, 24 * hour);
	assert.equal(first.mergeHold.nextCheck, 30 * hour);
	assert.equal(second.mergeHold?.nextCheck, 10 * minute);
	maintain(first, checked, { pr: first.url, mergeHold: "check package" }, 25 * hour);
	assert.equal(first.mergeHold.nextCheck, 31 * hour, "opportunistic verification keeps the established cadence");
} finally { rmSync(cwd, { recursive: true, force: true }); }
