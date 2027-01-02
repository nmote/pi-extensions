import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BacklogStore, formatItem, type BacklogItem } from "../exts/backlog/store.ts";
import { recordPullRequests } from "../exts/backlog/pull-requests.ts";
import { confirmPR, getPR, mergeHeld, ownedPR, permissions } from "../exts/backlog/supervision.ts";
import { acknowledge, briefing, mutateTask, steering } from "../exts/backlog/task.ts";
import { maintain } from "../exts/bakery/supervision.ts";
import type { Status } from "./github.ts";
import { schedulerSnapshot } from "./app.ts";
import { persistRefresh } from "./pr-refresh.ts";

const lower = "aaaaaa", upper = "bbbbbb";
const url = (id: string) => `https://github.com/org/repo/pull/${id === lower ? 1 : 2}`;
function result(id: string, changes: Partial<Status> = {}) {
	const status: Status = { state: "OPEN", head: "sha", headRef: id, target: id === upper ? lower : "main", title: "PR", updatedAt: "1",
		isDraft: true, ci: "pending", review: "waiting", mergeable: "unknown", threads: 0, fetched: 1, approvalsSatisfied: false, ...changes };
	return { id, url: url(id), status };
}
async function fixture(t: TestContext, autonomous = false) {
	const dir = mkdtempSync(join(tmpdir(), "pr-refresh-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const store = new BacklogStore(dir);
	for (const id of [lower, upper]) {
		const item: BacklogItem = { id, title: id, body: "", repos: [dir], assignedTo: "bakery", created: "1", updated: "1", status: "in_progress",
			bakery: { pullRequests: [{ repository: "org/repo", number: id === lower ? 1 : 2, url: url(id) }] } };
		if (id === upper) {
			const prerequisite = { url: url(lower), destination: "main" };
			if (autonomous) {
				const [ref] = item.bakery!.pullRequests!;
				item.bakery = { branch: "topic", base: "sha", policy: { mode: "autonomous", source: "repository" } };
				recordPullRequests(item, await store.load(), [{ ...ref, target: lower, prerequisite }]);
			} else ownedPR(item, url(id)).prerequisite = prerequisite;
		}
		await store.commit(new Map([[id, formatItem(item)]]), []);
	}
	const refresh = async (...results: ReturnType<typeof result>[]) => persistRefresh(store, { snapshot: await store.load() }, results, new AbortController().signal);
	const read = async (id: string) => getPR((await store.load()).items.get(id)!.item, url(id))!;
	const ack = (id: string) => mutateTask(store, id, (item, snapshot) => acknowledge(item, snapshot, briefing(item, snapshot).receipt));
	await refresh(result(lower), result(upper));
	const authority = async () => permissions((await store.load()).items.get(upper)!.item, url(upper));
	return { store, refresh, read, ack, authority };
}

test("held queue entry wakes the owner; closure retires rechecks until reopen", async t => {
	const { store, refresh, read, ack, authority } = await fixture(t, true);
	await ack(upper);
	const hold = (mergeHold: string | false) => mutateTask(store, upper, (item, snapshot) =>
		maintain(ownedPR(item, url(upper)), snapshot, { pr: url(upper), mergeHold }, 0));
	await hold("verify deployment");
	assert.equal((await authority()).mergeTarget, null);
	await schedulerSnapshot(store, 600000);
	await refresh(result(upper, { queued: true }));
	await hold(false);
	assert.deepEqual((await read(upper)).pending?.categories, ["queue entry; promptly attempt protective dequeue if still held"]);
	assert.equal((await authority()).mergeTarget, lower);
	await hold("verify deployment");
	await refresh(result(upper, { state: "CLOSED" }));
	await ack(upper);
	await schedulerSnapshot(store, 700000);
	assert.equal((await read(upper)).pending, undefined);
	await refresh(result(upper));
	await schedulerSnapshot(store, 700000);
	assert((await read(upper)).mergeHold?.notified);
});

test("PR receipts survive restart, duplicate refresh, ABA and superseded writes", async t => {
	const { store, refresh, read, ack } = await fixture(t);
	await ack(lower);
	const original = { snapshot: await store.load() };
	await refresh(result(lower, { feedback: "A", queued: true }));
	const [full, updates, steer] = await mutateTask(store, lower, (item, snapshot) => [briefing(item, snapshot).receipt,
		briefing(item, snapshot, "updates").receipt, steering(item, snapshot)[0].receipt]);
	await refresh(result(lower, { feedback: "B" }));
	await refresh(result(lower, { feedback: "A" }));
	await persistRefresh(store, original, [result(lower, { head: "stale" })], new AbortController().signal);
	await mutateTask(new BacklogStore(store.dir), lower, (item, snapshot) => {
		acknowledge(item, snapshot, full);
		acknowledge(item, snapshot, updates, "updates");
		acknowledge(item, snapshot, steer, "steer");
	});
	const pending = (await read(lower)).pending;
	assert.deepEqual(pending?.categories, ["feedback"]);
	await refresh(result(lower, { title: "edited", error: "partial" }));
	assert.deepEqual((await read(lower)).pending, pending);
	await refresh(result(lower, { queued: false, ciSettled: "retry" }));
	assert.deepEqual((await read(lower)).pending?.categories, ["feedback", "queue removal", "ci"]);
	await mutateTask(store, lower, (item, snapshot) => acknowledge(item, snapshot, steering(item, snapshot)[0].receipt, "steer"));
	await refresh(result(lower, { queued: true, ciSettled: "retry" }));
	assert.equal((await read(lower)).pending, undefined);
});

test("a delayed finish transfers only the original autonomous binding and invalidates confirmation", async t => {
	const { store, refresh, read, ack, authority } = await fixture(t, true);
	await refresh(result(upper, { target: "main" }));
	assert.equal((await authority()).hold, "unverified");
	const historical = "https://github.com/org/repo/pull/3";
	await mutateTask(store, lower, item => { item.bakery!.pullRequests!.push({ repository: "org/repo", number: 3, url: historical }); });
	await refresh({ ...result(lower, { state: "MERGED" }), url: historical });
	await mutateTask(store, upper, (item, snapshot) => maintain(ownedPR(item, url(upper)), snapshot, {
		pr: url(upper), invalidate: true, prerequisite: { url: historical, destination: "main" },
	}));
	await schedulerSnapshot(store);
	assert.equal((await authority()).hold, "unverified", "a historical merge with identical branches cannot replace the bound PR");
	await ack(upper);
	const displayed = await read(upper);
	await mutateTask(store, lower, item => {
		ownedPR(item, url(lower)).verified = { headRef: lower, target: "main" };
		item.status = "done";
	});
	await schedulerSnapshot(new BacklogStore(store.dir));
	const pr = await read(upper);
	assert.deepEqual(pr.binding, { target: "main" });
	assert.equal((await authority()).mergeTarget, "main");
	assert(pr.pending && pr.revision !== displayed.revision);
	await assert.rejects(confirmPR(store, upper, url(upper), displayed, "accept"), /changed/);
	await ack(upper);
	await schedulerSnapshot(store);
	assert.equal((await read(upper)).pending, undefined);
});

test("accepting a held destination consumes the autonomous transfer path before proof arrives", async t => {
	const { store, refresh, read, authority } = await fixture(t, true);
	await refresh(result(upper, { target: "main" }));
	assert.equal((await authority()).hold, "unverified");
	await confirmPR(store, upper, url(upper), await read(upper), "accept");
	assert.deepEqual((await read(upper)).binding, { target: "main" });
	assert.equal((await authority()).mergeTarget, "main");
	await refresh(result(upper, { target: "other" }), result(lower, { state: "MERGED" }));
	assert.equal((await authority()).hold, "unexpected");
	assert.deepEqual((await read(upper)).binding, { target: "main" });
});

test("contradictory stack proof changes the hold once, without granting a new destination", async t => {
	const { store, refresh, read, ack, authority } = await fixture(t, true);
	await refresh(result(upper, { target: "main" }));
	const held = await read(upper);
	await mutateTask(store, lower, item => {
		ownedPR(item, url(lower)).verified = { headRef: "unrelated", target: "main" };
		item.status = "done";
	});
	await assert.rejects(confirmPR(store, upper, url(upper), held, "accept"), /proof changed/);
	await schedulerSnapshot(store);
	assert.equal((await authority()).hold, "unexpected");
	assert.notEqual((await read(upper)).revision, held.revision);
	await assert.rejects(confirmPR(store, upper, url(upper), held, "accept"), /changed/);
	await ack(upper);
	await schedulerSnapshot(store);
	assert.equal((await read(upper)).pending, undefined);
});

test("a verified finish between refreshes wakes only the recorded stack and respects held revocation", async t => {
	const { store, refresh, read, ack } = await fixture(t);
	await confirmPR(store, upper, url(upper), await read(upper), "merge");
	await refresh(result(upper, { target: "main" }));
	await confirmPR(store, upper, url(upper), await read(upper), "merge");
	await ack(upper);
	await mutateTask(store, lower, item => {
		ownedPR(item, url(lower)).verified = { headRef: lower, target: "main" };
		item.status = "done";
	});
	await schedulerSnapshot(new BacklogStore(store.dir));
	assert.deepEqual((await read(upper)).pending?.categories, [`prerequisite merged: ${url(lower)}`]);
	assert.equal((await read(upper)).merge, undefined);
	await ack(upper);
	await schedulerSnapshot(store);
	assert.equal((await read(upper)).pending, undefined);
});

test("conflicting finish evidence wakes the dependent without transferring signoff", async t => {
	const { store, refresh, read, ack } = await fixture(t);
	await confirmPR(store, upper, url(upper), await read(upper), "merge");
	await refresh(result(lower, { headRef: "unexpected" }), result(upper, { target: "main" }));
	await ack(upper);
	await mutateTask(store, lower, item => {
		ownedPR(item, url(lower)).verified = { headRef: lower, target: "main" };
		item.status = "done";
	});
	await schedulerSnapshot(store);
	const pr = await read(upper);
	assert(pr.prerequisite?.merged && pr.pending);
	assert(mergeHeld(pr));
});

test("only a recorded merged base preserves signoff across retargeting; closure isn't completion", async t => {
	const { store, refresh, read, ack } = await fixture(t);
	const grant = async () => confirmPR(store, upper, url(upper), await read(upper), "merge");
	await grant();
	await ack(upper);
	await refresh(result(upper, { target: "main", head: "restacked" }));
	assert(mergeHeld(await read(upper)), "missing lower result holds, not revokes, signoff");
	await refresh(result(lower, { state: "MERGED" }));
	const pr = await read(upper);
	assert.equal(pr.merge, "main");
	assert(pr.pending?.categories.includes(`prerequisite merged: ${url(lower)}`));
	await ack(upper);
	await refresh(result(upper, { target: "other" }));
	assert.equal((await read(upper)).merge, undefined);
	await assert.rejects(confirmPR(store, upper, url(upper), pr, "merge"), /changed/);
	await refresh(result(upper, { state: "CLOSED" }));
	await ack(upper);
	await refresh(result(upper, { state: "CLOSED", head: "different" }));
	assert.equal((await read(upper)).pending, undefined);
	await refresh(result(upper));
	assert((await read(upper)).pending?.categories.includes("open"));
});
