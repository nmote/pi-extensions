import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restoreResponsibility } from "../exts/backlog/operations.ts";
import { BacklogStore, formatItem, type BacklogItem } from "../exts/backlog/store.ts";
import { mutateTask } from "../exts/backlog/task.ts";
import { suspend, takeUpdates } from "../exts/backlog/threads.ts";
import { deliver } from "../exts/bakery/delivery.ts";
import { checkout } from "../exts/bakery/local.ts";
import { schedule } from "./model.ts";
import { persistRefresh } from "./pr-refresh.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "bakery-review-")));
const store = new BacklogStore(join(home, "backlog"));
const local = join(home, "local"), remote = join(home, "remote");
const root = "aaaaaa", handoff = "bbbbbb", owner = "cccccc";
const pr = { repository: "org/repo", number: 1, url: "https://github.com/org/repo/pull/1" };
const next = { ...pr, number: 2, url: "https://github.com/org/repo/pull/2" };
const evidence = { summary: "implemented", validation: "verified", integration: "accepted" };
const ready = async () => schedule(await store.load(), new Map()).candidates.map(c => c.id);
const read = async (id: string) => (await store.load()).items.get(id)!.item;
try {
	Object.assign(process.env, { PI_CODING_AGENT_DIR: home, BAKERY_TARGET: "main", GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.org", GIT_COMMITTER_EMAIL: "test@example.org" });
	writeFileSync(join(home, "bakery.json"), JSON.stringify({ repositories: { [local]: { delivery: "local" }, [remote]: { delivery: "pr" } } }));
	for (const repo of [local, remote]) {
		mkdirSync(repo);
		checkout(repo)("init", "-qb", "main");
		checkout(repo)("commit", "--allow-empty", "-qm", "base");
	}
	for (const [id, repo, parent] of [[root, local], [handoff, local, root], [owner, remote, handoff]]) {
		const branch = `bakery-${id}`, base = checkout(repo)("rev-parse", "main"), cwd = join(home, id);
		checkout(repo)("worktree", "add", "-qb", branch, cwd);
		const item: BacklogItem = { id, repos: [repo], parent, created: "1", updated: "1", status: "in_progress", assignedTo: "bakery",
			title: id, body: "", bakery: { base, branch } };
		await store.commit(new Map([[id, formatItem(item)]]), []);
	}
	const branch = checkout(join(home, handoff));
	writeFileSync(join(home, handoff, "result"), "value");
	branch("add", "result");
	branch("commit", "-qm", "implement");
	checkout(join(home, root))("merge", "--ff-only", `bakery-${handoff}`);
	async function publish(id: string, action: "checkpoint" | "deliver" | "finish") {
		const mode = process.env.BAKERY_DELIVERY = id === root ? "local" : id === owner ? "pr" : "branch";
		const refs = id !== owner ? {} : action === "finish" ? { merged: [pr.url, next.url] } : { pullRequests: [action === "checkpoint" ? pr : next] };
		const attempt = (prepared?: string) => mutateTask(store, id, (item, snapshot) =>
			deliver(item, snapshot, join(home, id), { ...evidence, ...refs }, action, mode === "local" ? "main" : undefined, prepared));
		const result = await attempt();
		if (result && "prepare" in result) await attempt(result.prepare);
	}
	const sleep = (id: string) => mutateTask(store, id, (_, snapshot) => assert(suspend(snapshot, id, "Await acceptance")));
	const resume = (id: string) => mutateTask(store, id, (item, snapshot) => {
		delete item.bakery!.wait;
		return takeUpdates(snapshot, id).join("\n");
	});
	await sleep(root);
	await sleep(handoff);
	const merged = async (url: string) => persistRefresh(store, { snapshot: await store.load() }, [{ id: owner, url,
		status: { state: "MERGED", head: "sha", headRef: "topic", target: "main", title: "PR", updatedAt: "1", isDraft: false,
			ci: "success", review: "approved", mergeable: "unknown", threads: 0, fetched: 1, approvalsSatisfied: true } }], new AbortController().signal);
	await publish(owner, "checkpoint");
	await merged(pr.url);
	assert.match(await resume(owner), /PR update .*merged/);
	assert.equal((await read(owner)).status, "in_progress");
	checkout(join(home, owner))("commit", "--allow-empty", "-qm", "second increment");
	await publish(owner, "deliver");
	assert((await ready()).includes(owner), "delivery survives restart before suspend");
	await sleep(owner);
	for (const id of [handoff, root]) {
		assert.deepEqual(await ready(), [id]);
		assert.match(await resume(id), /in_review:/);
		await assert.rejects(publish(id, "finish"), /Unfinished child/);
		await publish(id, "deliver");
		await sleep(id);
	}
	assert.deepEqual(await ready(), []);
	checkout(local)("commit", "--allow-empty", "-qm", "unrelated");
	await merged(pr.url);
	assert.deepEqual(await ready(), [], "acknowledged merge doesn't wake the remaining stack");
	await merged(next.url);
	for (const id of [owner, handoff, root]) {
		assert.deepEqual(await ready(), [id]);
		assert.match(await resume(id), id === owner ? /PR update .*merged/ : /Child .* done:/);
		await publish(id, "finish");
		assert.equal((await read(id)).bakery?.deliveries?.length, 1);
	}
	assert.deepEqual(await ready(), []);
	assert.equal(checkout(local)("log", "-1", "--format=%s"), "unrelated");

	// Legacy roots may resume before a PR hidden below a completed handoff.
	await mutateTask(store, root, item => { item.status = "in_review"; });
	await mutateTask(store, owner, item => {
		item.status = "in_review";
		item.bakery!.wait = { reason: "Prerequisite" };
		item.bakery!.followUp = true;
	});
	assert.deepEqual(await ready(), [owner], "legacy prerequisite exhaustion survives PR ownership");
	await assert.rejects(publish(root, "finish"), /Unfinished child cccccc/);
	await mutateTask(store, root, item => { item.bakery!.followUp = true; }, restoreResponsibility);
	assert.equal((await read(handoff)).status, "in_review");

	// Descendant-first recovery must also wake a resting root that saw the first finish.
	await mutateTask(store, root, item => { delete item.bakery!.followUp; });
	await mutateTask(store, handoff, item => { item.status = "done"; });
	await mutateTask(store, owner, item => { delete item.bakery!.wait; }, restoreResponsibility);
	await publish(owner, "finish");
	await resume(handoff);
	await publish(handoff, "finish");
	assert.deepEqual(await ready(), [root]);
	assert.match(await resume(root), /Completion:/);
	assert.deepEqual(await ready(), []);

	await mutateTask(store, handoff, item => { delete item.bakery; });
	await mutateTask(store, owner, item => { item.status = "in_review"; }, restoreResponsibility);
	assert.equal((await read(handoff)).status, "in_review");
	assert.equal((await read(handoff)).bakery?.deliveries, undefined);
} finally { rmSync(home, { recursive: true, force: true }); }
