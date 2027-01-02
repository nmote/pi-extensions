import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runBacklogOperations, type BacklogOperation } from "./operations.ts";
import { pullRequestUrl, recordPullRequests } from "./pull-requests.ts";
import { BacklogStore, formatItem, type BacklogItem } from "./store.ts";
import { ask } from "./threads.ts";

const id = "aaaaaa", at = "2026-01-01T00:00:00Z";
const pr = (number: number) => ({ repository: "Org/Repo", number, url: `https://github.com/org/repo/pull/${number}` });

test("autonomous bindings are fixed at first publication, including a reverse-order stack", () => {
	const owner: BacklogItem = { id, title: "Publish", body: "", repos: ["/repo"], assignedTo: "bakery", status: "in_progress", created: at, updated: at,
		bakery: { policy: { mode: "autonomous", source: "repository" } } };
	const snapshot = { items: new Map(), errors: new Map() };
	const bottom = { ...pr(1), target: "main" };
	const top = { ...pr(2), target: "stack", prerequisite: { url: "Org/Repo#1", destination: "main" } };
	assert.throws(() => recordPullRequests(owner, snapshot, [bottom, pr(2)]), /target/);
	assert.throws(() => recordPullRequests(owner, snapshot, [top]), /available/);
	assert.throws(() => recordPullRequests(owner, snapshot, [bottom, top], true), /merged/);
	for (const url of [pr(2).url, "org/other#1"]) {
		assert.throws(() => recordPullRequests(owner, snapshot, [{ ...top, prerequisite: { url, destination: "main" } }]), /another PR/);
	}
	assert.equal(owner.bakery!.pullRequests, undefined);
	const evidence = recordPullRequests(owner, snapshot, [top, bottom]);
	assert.deepEqual(evidence, [2, 1].map(n => ({ ...pr(n), repository: "org/repo" })));
	assert.deepEqual(owner.bakery!.pullRequests, evidence);
	recordPullRequests(owner, snapshot, [pr(2)]);
	assert.throws(() => recordPullRequests(owner, snapshot, [{ ...top, target: "other" }]), /republication/);
	assert.throws(() => recordPullRequests(owner, snapshot, [{ ...bottom, prerequisite: { url: pr(2).url, destination: "other" } }]), /republication/);
	const [upper, lower] = owner.bakery!.supervision!;
	assert.deepEqual(upper.binding, { target: "stack", prerequisite: { url: pr(1).url, destination: "main" } });
	delete lower.binding;
	assert.throws(() => recordPullRequests(owner, snapshot, [bottom]), /republication/);
	lower.verified = true;
	assert.throws(() => recordPullRequests(owner, snapshot, [pr(1), { ...top, ...pr(3) }]), /merged/);
});

test("PR review, abandonment and acceptance retain cumulative ownership", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "backlog-pr-"));
	process.env.PI_CODING_AGENT_DIR = cwd;
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const store = new BacklogStore(join(cwd, "store"));
	const ctx = { cwd, interactive: true, sessionId: "human" };
	const run = (...ops: BacklogOperation[]) => runBacklogOperations(store, ops, ctx);
	const owner: BacklogItem = { id, title: "Publish", body: "", repos: [join(cwd, "other")], assignedTo: "bakery",
		status: "in_progress", created: at, updated: at };
	const save = () => store.commit(new Map([[id, formatItem(owner)]]), []);
	const snapshot = await store.load();
	assert.throws(() => recordPullRequests(owner, snapshot, [{ ...pr(1), url: pr(2).url }]), /Invalid/);
	assert.throws(() => recordPullRequests(owner, snapshot, [pr(1), pr(1)]), /Duplicate/);
	for (const invalid of ["org/repo#0", "org/repo#9007199254740992", "https://github.com.evil/org/repo/pull/1"]) {
		assert.throws(() => pullRequestUrl(invalid));
	}
	const complete = { action: "update", id, status: "done" };
	const drop = { ...complete, status: "dropped" };
	owner.bakery = { branch: `bakery-${id}` };
	await save();
	writeFileSync(join(cwd, "bakery.json"), JSON.stringify({ repositories: { [owner.repos[0]]: { delivery: "pr" } } }));
	const disguise = { action: "update", id, title: "[non-code] Skip" };
	await assert.rejects(run({ ...complete, assignedTo: "", title: disguise.title }), /requires Bakery finish/);
	await assert.rejects(run(disguise, complete), /provisioned PR branch/);
	const release = { action: "update", id, assignedTo: "" };
	await assert.rejects(run(release, { ...complete, assignedTo: "bakery" }), /requires Bakery finish/);
	await run(release);
	await assert.rejects(run(disguise), /provisioned PR branch/);
	await run(complete);
	await assert.rejects(run({ action: "update", id, assignedTo: "bakery" }), /requires Bakery finish/);
	const record = { at, repo: owner.repos[0], branch: "topic", commit: "tip", summary: "PR", validation: "tested", integration: "merge" };
	const first = recordPullRequests(owner, snapshot, [pr(1)]);
	owner.bakery!.checkpoints = [{ ...record, recipient: "pr", pullRequests: first }];
	await save();
	await assert.rejects(run(complete), /Only Bakery finish/);
	await assert.rejects(run({ ...complete, status: "in_review" }), /Only Bakery deliver/);
	ask(owner, "Which target?", "question");
	await save();
	await assert.rejects(run(drop), /Outstanding questions/);
	delete owner.bakery!.threads;
	await save();
	await assert.rejects(runBacklogOperations(store, [drop], { cwd }), /interactive/);
	await assert.rejects(run(drop, { action: "add", title: "Child", parent: id }), /Unfinished descendant/);
	await run(drop);
	assert.equal((await store.load()).items.get(id)?.item.status, "dropped");
	await assert.rejects(run(complete), /Only Bakery finish/);
	recordPullRequests(owner, snapshot, [pr(1), pr(2)]);
	const last = recordPullRequests(owner, snapshot, [pr(2)]);
	owner.bakery!.deliveries = [{ ...record, pullRequests: last }];
	owner.status = "in_review";
	owner.bakery!.followUp = true;
	await save();
	await assert.rejects(run(complete), /Only Bakery finish/);
	await assert.rejects(run(drop), /follow-up/);
	delete owner.bakery!.followUp;
	await save();
	const read = { action: "read", id };
	const [current, points, deliveries, list] = await run(read, { ...read, section: "checkpoints" }, { ...read, section: "deliveries" },
		{ action: "list", pr: "ORG/Repo#1" });
	assert.equal(current.match(/PR: /g)?.length, 2);
	assert(points.includes(pr(1).url) && !points.includes(pr(2).url));
	assert(!deliveries.includes(pr(1).url) && deliveries.includes(pr(2).url));
	assert(list.includes(`${id} [in_review`));
	await run(drop);
	for (const number of [1, 2]) {
		const [found] = await run({ action: "list", pr: pr(number).url });
		assert(found.includes(`${id} [dropped`));
	}
	assert.deepEqual((await store.load()).items.get(id)?.item.bakery, owner.bakery);
	await save();
	const [, ready] = await run({ action: "add", title: "Next", dependsOn: [id] }, { action: "list", blocked: false });
	assert(ready.includes("Next"));
	await assert.rejects(runBacklogOperations(store, [complete], { cwd }), /interactive/);
	await assert.rejects(run(drop), /active prerequisite/);
	for (const update of [{ assignedTo: "" }, { title: "[non-code] Publish" }]) {
		await assert.rejects(run({ action: "update", id, ...update }), /PR owner/);
	}
	await assert.rejects(run(complete), /Only Bakery finish/);
	owner.status = "done";
	await save();
	const [found] = await run({ action: "list", pr: pr(2).url });
	assert(found.includes(`${id} [done`));
	await assert.rejects(run({ ...complete, status: "open" }), /Only Bakery finish/);
});
