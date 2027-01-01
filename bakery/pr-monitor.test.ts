import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BacklogStore, formatItem, type BacklogItem } from "../exts/backlog/store.ts";
import { acknowledge, briefing, mutateTask } from "../exts/backlog/task.ts";
import { Bakery } from "./app.ts";
import { GitHubAuth, GitHubLimit, type Status } from "./github.ts";
import { schedule } from "./model.ts";
import { PRMonitor } from "./pr-monitor.ts";

const id = "aaaaaa";
const ref = (number: number) => ({ repository: "org/repo", number, url: `https://github.com/org/repo/pull/${number}` });
const status: Status = { state: "OPEN", head: "sha", headRef: "branch", target: "main", title: "PR", updatedAt: "1",
	isDraft: true, ci: "pending", review: "waiting", mergeable: "unknown", fetched: 1, approvalsSatisfied: false };

async function fixture(t: TestContext, count: number) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pr-monitor-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const store = new BacklogStore(join(home, "backlog"));
	const item: BacklogItem = { id, title: id, body: "", repos: [home], assignedTo: "bakery", created: "1", updated: "1", status: "in_review",
		bakery: { pullRequests: Array.from({ length: count }, (_, i) => ref(i + 1)) } };
	await store.commit(new Map([[id, formatItem(item)]]), []);
	return { store, home };
}

test("idle transitions, closed/reopened and merged PRs, manual cadence and shared work", async t => {
	const { store } = await fixture(t, 0);
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	const calls: number[] = [];
	let gate: Promise<void> | undefined;
	let state: Status["state"] = "CLOSED";
	const monitor = new PRMonitor(store, () => {}, async ({ number }) => {
		calls.push(number);
		await gate;
		return { ...status, state };
	});
	const tick = async () => monitor.tick(await store.load());
	const add = (n: number) => mutateTask(store, id, item => {
		((item.bakery ??= {}).pullRequests ??= []).push(ref(n));
	});
	await tick();
	await monitor.refresh();
	assert.deepEqual(calls, []);
	await add(1);
	await tick();
	assert.deepEqual(calls, [1]);
	await add(2);
	now += 119_999;
	await tick();
	assert.equal(calls.length, 1);
	state = "OPEN";
	let release!: () => void;
	gate = new Promise(resolve => { release = resolve; });
	const manual = monitor.refresh();
	now++;
	assert.equal(monitor.refresh(), manual);
	await tick();
	release();
	await manual;
	assert.deepEqual(calls, [1, 2, 1]);
	now += 119_999;
	await tick();
	assert.equal(calls.length, 3);
	now++;
	state = "MERGED";
	await tick();
	await tick();
	await monitor.refresh();
	assert.equal(calls.length, 5);
	await add(3);
	await tick();
	assert.deepEqual(calls.slice(5), [3]);
});

test("rate limits stop queued requests, gate manual refresh and back off once per round", async t => {
	const { store } = await fixture(t, 6);
	let now = Date.now(), calls = 0;
	t.mock.method(Date, "now", () => now);
	let failure: Error | undefined;
	const monitor = new PRMonitor(store, () => {}, async () => {
		calls++;
		if (failure) throw failure;
		return status;
	});
	await monitor.refresh();
	assert.equal(calls, 6);
	for (const [kind, delay, explicit] of [["primary", 900_000, true], ["secondary", 120_000], ["secondary", 240_000], ["secondary", 15_000, true]] as const) {
		const before: number = calls;
		failure = new GitHubLimit(kind, explicit ? now + delay : undefined);
		await monitor.refresh();
		assert.equal(monitor.cooldown, now + delay);
		assert(monitor.entries.every(entry => entry.status && entry.error));
		now += delay - 1;
		await monitor.refresh();
		await monitor.tick(await store.load());
		assert.equal(calls, before + 4);
		now++;
	}
	failure = new GitHubAuth();
	await monitor.tick(await store.load());
	assert(!monitor.authFailed, "a short Retry-After does not advance the automatic cycle");
	await monitor.refresh();
	assert(monitor.authFailed);
	failure = new Error("offline");
	await monitor.refresh();
	assert(monitor.authFailed);
	failure = undefined;
	now += 120_000;
	await monitor.tick(await store.load());
	assert(!monitor.authFailed);
	assert(monitor.entries.every(entry => !entry.error));
	failure = new GitHubLimit("secondary");
	await monitor.refresh();
	assert.equal(monitor.cooldown, now + 120_000);
});

test("scheduler observes while paused, wakes resting owner on resume and cancels at shutdown", { timeout: 15_000 }, async t => {
	const { store, home } = await fixture(t, 1);
	process.env.PI_CODING_AGENT_DIR = home;
	delete process.env.BAKERY_ID;
	writeFileSync(join(home, "bakery.json"), JSON.stringify({ repositories: { [home]: { delivery: "pr" } } }));
	let now = Date.now(), feedback = "first";
	t.mock.method(Date, "now", () => now);
	let started: (() => void) | undefined, aborted = false, partial = false;
	const app = new Bakery(store, undefined, async (_, signal) => {
		if (started) {
			started();
			return new Promise<never>((_, reject) => signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }));
		}
		return partial ? { ...status, error: "Incomplete feedback" } : { ...status, feedback };
	});
	const observed = () => new Promise<void>(resolve => {
		const unsubscribe = app.subscribe(() => {
			const pr = app.view().snapshot.items.get(id)?.item.bakery?.supervision?.[0];
			if (!pr?.pending || pr.observed?.feedback !== feedback) return;
			unsubscribe();
			resolve();
		});
	});
	const ack = () => mutateTask(store, id, (item, snapshot) => acknowledge(item, snapshot, briefing(item, snapshot).receipt));
	app.toggleGlobalPause();
	try {
		await Promise.all([observed(), app.start()]);
		assert.deepEqual(app.view().active, []);
		await ack();
		await app.setPaused(id, true);
		feedback = "edited";
		now += 120_000;
		app.toggleGlobalPause();
		await observed();
		app.toggleGlobalPause();
		assert.deepEqual(app.view().active, []);
		assert.deepEqual(schedule(await store.load(), new Map()).candidates, []);
		await app.setPaused(id, false);
		assert.deepEqual(schedule(await store.load(), new Map()).candidates, [{ id }]);
		await ack();
		partial = true;
		await app.prs.refresh();
		partial = false;
		await app.prs.refresh();
		assert.deepEqual(schedule(await store.load(), new Map()).candidates, []);
		await new Promise<void>(resolve => { started = resolve; void app.prs.refresh(); });
	} finally { await app.quit(); }
	assert(aborted);
});
