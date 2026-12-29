import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { readCosts } from "../exts/backlog/costs.ts";
import { BacklogStore, formatItem, type BacklogItem } from "../exts/backlog/store.ts";
import { descriptionKey, mutateTask } from "../exts/backlog/task.ts";
import { ask, pending, respond, suspend } from "../exts/backlog/threads.ts";
import { Bakery } from "./app.ts";
import type { Run } from "./model.ts";
import "./fixtures/proc.ts";
import { launch } from "./worker.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "bakery-e2e-")));
const home = join(root, "agent");
const store = new BacklogStore(join(home, "backlog"));
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const first = join(root, "first"), second = join(root, "second");
const fixture = {
	cli: resolve(import.meta.dirname, "../node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
	extension: join(import.meta.dirname, "fixtures/provider.ts"),
};

function prompt(run: Run) {
	return run.activity.find(a => a.kind === "bakery" && a.text.startsWith("Bakery #"))?.text ?? "";
}

async function run(count: number, liveCosts?: Set<number>, pauseAfterTool?: string) {
	const initial = git(second, "rev-parse", "main");
	const app = new Bakery(store, opts => {
		if (opts.cwd.startsWith(second + "/")) assert.equal(git(second, "rev-parse", "main"), initial, "only the root can land");
		// Force Git's shared metadata write to fail without changing sandbox policy.
		if (opts.id === "cccccc") writeFileSync(join(git(opts.cwd, "rev-parse", "--absolute-git-dir"), "index.lock"), "", { flag: "wx" });
		return launch(opts, fixture);
	});
	try {
		await new Promise<void>((done, fail) => {
			const timer = setTimeout(() => fail(new Error(JSON.stringify([app.view().notice, app.view().recent, app.view().active]))), 90_000);
			app.subscribe(() => {
				const { recent, notice, active } = app.view();
				for (const run of active) {
					if (run.cost !== undefined) liveCosts?.add(run.cost);
					if (run.id === pauseAfterTool && run.activity.some(a => a.kind === "tool" && a.status === "success")) {
						pauseAfterTool = undefined;
						void app.setPaused(run.id, true).catch(fail);
					}
				}
				if (notice || recent.length >= count || recent.some(r => r.id !== "cccccc" && app.view().errors.has(r.id))) {
					clearTimeout(timer);
					if (notice) fail(new Error(notice));
					else done();
				}
			});
			void app.start().catch(fail);
		});
	} finally { await app.quit(); }
	return app.view().recent.reverse();
}

try {
	Object.assign(process.env, {
		HOME: home, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: home, PI_BACKLOG_DIR: store.dir, BAKERY_FIXTURE_API_KEY: "offline",
		GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.org", GIT_COMMITTER_EMAIL: "test@example.org",
	});
	for (const name of Object.keys(process.env)) {
		if (name.startsWith("PI_SUBAGENT_") || name === "PI_CODING_AGENT_SESSION_DIR" || name === "BAKERY_ID") delete process.env[name];
	}
	for (const cwd of [first, second]) {
		mkdirSync(cwd);
		git(cwd, "init", "-b", "main");
		git(cwd, "commit", "--allow-empty", "-m", "base");
	}
	mkdirSync(join(home, "extensions"), { recursive: true });
	const config = (file: string, value: unknown) => writeFileSync(join(home, file), JSON.stringify(value));
	const repositories = { [first]: { delivery: "local" }, [second]: { delivery: "local" } };
	config("bakery.json", { repositories });
	config("settings.json", { defaultProvider: "bakery-fixture", defaultModel: "test", retry: { enabled: false }, compaction: { keepRecentTokens: 1 } });
	config("extensions/small-model.json", { provider: "bakery-fixture", model: "test" });
	config("extensions/auto-approve.json", { imports: ["builtin:defaults"], deny: [{ tool: "bash", pattern: "^touch denied$" }], allow: [
		{ tool: "bash", pattern: "^printf '(blue|green)\\\\n' > bakery\\.txt && git add -- bakery\\.txt && git commit -m 'Add bakery color' -- bakery\\.txt$", allowShellOperators: true },
		{ tool: "bash", pattern: "^git status --short$" },
		{ tool: "bash", pattern: "^test -s bakery\\.txt$" },
		{ tool: "bash", pattern: "^git merge --ff-only [0-9a-f]{40}([0-9a-f]{24})?$" },
	] });
	const items = new Map<string, string>();
	function add(id: string, body: string, fields: Partial<BacklogItem> = {}) {
		items.set(id, formatItem({ id, title: "Offline test", body, status: "open", repos: [first], assignedTo: "bakery",
			created: String(items.size), updated: "0", ...fields }));
	}
	add("aaaaaa", "FIXTURE_WAIT");
	add("cccccc", "FIXTURE_OK");
	const chain = ["nnnnnn", "bbbbbb", "dddddd"];
	add("dddddd", "FIXTURE_PARENT", { repos: [second] });
	add("bbbbbb", "FIXTURE_PARENT", { parent: "dddddd", repos: [second] });
	add("nnnnnn", "FIXTURE_LEAF", { parent: "bbbbbb", repos: [second] });
	add("eeeeee", "FIXTURE_DENY");
	add("ffffff", "Unassigned", { assignedTo: undefined });
	add("gggggg", "Dropped", { status: "dropped" });
	add("hhhhhh", "Blocked", { dependsOn: ["gggggg"] });
	add("jjjjjj", "Completed", { status: "done" });
	await store.commit(items, []);
	const runs = (await run(6)).sort((a, b) => a.started - b.started);
	assert.ok(runs[1].started < runs[0].ended!, "default workers overlap");
	config("bakery.json", { repositories, maxWorkers: 1 });
	assert.deepEqual(runs.map(r => r.id).sort(), ["aaaaaa", "bbbbbb", "cccccc", "dddddd", "eeeeee", "nnnnnn"], JSON.stringify(runs));
	const byId = (id: string) => runs.find(run => run.id === id)!;
	for (const [index, id] of chain.entries()) {
		assert.equal(byId(id).outcome, "suspended");
		if (index) assert.ok(byId(chain[index - 1]).ended! <= byId(id).started);
	}
	assert.equal(byId("aaaaaa").outcome, "suspended");
	assert.equal(byId("aaaaaa").cost, 0.375);
	assert.equal((await readCosts(store.dir)).get("aaaaaa"), 0.375);
	assert.match(byId("cccccc").outcome!, /index\.lock/);
	assert.equal(git(first, "rev-parse", "bakery-cccccc"), git(first, "rev-parse", "main"));
	assert.equal(byId("eeeeee").outcome, "suspended", JSON.stringify(runs));
	assert.ok(!existsSync(join(first, ".worktrees/backlog/eeeeee/denied")));
	const before = await store.load();
	assert.equal(before.items.get("cccccc")!.item.status, "in_progress");
	assert.equal(before.items.get("cccccc")!.item.bakery?.deliveries, undefined);
	const waiting = before.items.get("aaaaaa")!.item.bakery!;
	assert.equal(waiting.wait?.until, "question_answered");
	assert.equal(waiting.sessions?.length, 1);
	assert.equal(byId("aaaaaa").session, waiting.sessions[0]);
	const claims = join(first, ".worktrees/backlog");
	const slot = realpathSync(join(claims, "aaaaaa"));
	const initial = prompt(byId("dddddd"));
	assert.match(initial, /Bakery assignment dddddd.*Offline test\nFIXTURE_PARENT/s);
	assert.doesNotMatch(initial, /Children:|Read the item/);
	const decision = await mutateTask(store, "bbbbbb", item => ask(item, "Confirm color?", "question"));
	const [dispatch] = await run(1);
	assert.equal(dispatch.outcome, "answered", JSON.stringify(dispatch));
	assert.match(prompt(dispatch), /Bakery supervisor dispatch.*Confirm color/s);
	await mutateTask(store, "bbbbbb", (_, state) => respond(state, "bbbbbb", decision.id, 2, "human", "answer", "Confirmed"));
	const landed: string[] = [];
	for (const [color, answer] of [["blue", "green"], ["green", "finalize"]]) {
		const snapshot = await store.load();
		const head = git(second, "rev-parse", "main");
		assert.equal(git(second, "show", "main:bakery.txt"), color);
		landed.push(head);
		for (const id of chain) {
			const item = snapshot.items.get(id)!.item;
			const data = item.bakery!;
			assert.equal(item.status, "in_progress");
			assert.equal(data.deliveries, undefined);
			assert.deepEqual(data.sessions, before.items.get(id)!.item.bakery!.sessions);
			assert.equal(data.branch, `bakery-${id}`);
			assert.equal(git(join(second, ".worktrees/backlog", id), "rev-parse", "HEAD"), head);
			assert.deepEqual(data.checkpoints?.map(c => c.commit), landed);
			const checkpoint = data.checkpoints!.at(-1)!;
			assert.equal(checkpoint.recipient, item.parent ?? "local");
			assert.equal(checkpoint.validation, "test -s bakery.txt");
			if (item.parent) {
				const parent = snapshot.items.get(item.parent)!.item;
				assert.deepEqual(parent.bakery?.integrations, landed.map(commit => ({ child: id, commit, into: commit })));
			} else assert.equal(checkpoint.accepted, head);
		}
		const thread = snapshot.items.get("nnnnnn")!.item.bakery!.threads!.at(-1)!;
		await mutateTask(store, "nnnnnn", (_, state) => respond(state, "nnnnnn", thread.id, 1, "human", "answer", answer));
		const next = await run(chain.length);
		assert.deepEqual(next.map(r => r.id), chain, JSON.stringify(next));
		for (const run of next) {
			assert.match(prompt(run), /Resume task execution/);
			assert.doesNotMatch(prompt(run), /Bakery assignment|Children:|Current description|FIXTURE_/);
		}
		assert.match(prompt(next[0]), new RegExp(`answered by human: ${answer}`));
		if (answer === "green") assert.match(prompt(next[1]), /answered by human: Confirmed.*Child nnnnnn checkpoint/s);
		else assert.doesNotMatch(prompt(next[1]), /Confirmed/);
		assert.equal(next[2].session, dispatch.session);
		assert.match(prompt(next[2]), answer === "green" ? /Child bbbbbb checkpoint.*"commit"/s : /Child bbbbbb done.*"commit"/s);
		assert.ok(next.every(r => r.outcome === (answer === "finalize" ? "finished" : "suspended")), JSON.stringify(next));
	}
	await mutateTask(store, "aaaaaa", (item, snapshot) => {
		item.title = "Edited task";
		item.body = "FIXTURE_WAIT revised";
		respond(snapshot, "aaaaaa", waiting.threads![0].id, 1, "human", "answer", "blue");
	});
	const liveCosts = new Set<number>();
	const resumed = await run(1, liveCosts);
	assert.ok(liveCosts.has(0.375) && liveCosts.has(0.5));
	assert.equal(resumed[0].outcome, "finished", JSON.stringify(resumed));
	assert.equal(resumed[0].cost, 0.75);
	assert.equal((await readCosts(store.dir)).get("aaaaaa"), 0.75, "resuming counts only new usage");
	assert.match(prompt(resumed[0]), /Resume task execution.*Edited task\nFIXTURE_WAIT revised.*answered by human: blue/s);
	const after = await store.load();
	assert.deepEqual(after.items.get("aaaaaa")!.item.bakery!.sessions, waiting.sessions);
	assert.equal(git(second, "rev-parse", "main"), landed.at(-1));
	for (const id of ["aaaaaa", ...chain]) {
		const item = after.items.get(id)!.item;
		assert.equal(item.status, "done");
		const result = item.bakery!.deliveries![0];
		assert.equal(result.commit, git(item.repos[0], "rev-parse", "main"));
		assert.match(result.cleanup!, /^released worktree/);
		assert.ok(!existsSync(join(item.repos[0], ".worktrees/backlog", id)));
		assert.equal(git(item.repos[0], "branch", "--list", `bakery-${id}`), item.parent ? `bakery-${id}` : "");
		assert.equal(result.branch, item.parent ? `bakery-${id}` : "main");
		if (item.parent) assert.equal(git(second, "rev-parse", result.branch!), result.commit);
		assert.equal(git(item.repos[0], "rev-list", "--count", "main"), id === "aaaaaa" ? "2" : "3");
	}
	for (const id of ["ffffff", "gggggg", "hhhhhh", "jjjjjj"]) assert.equal(formatItem(after.items.get(id)!.item), items.get(id));

	items.clear();
	add("kkkkkk", "Supervisor", { status: "in_progress", dependsOn: ["gggggg"] });
	add("mmmmmm", "Child", { parent: "kkkkkk" });
	await store.commit(items, []);
	const question = await mutateTask(store, "mmmmmm", (item, snapshot) => {
		const thread = ask(item, "Choose an interface", "question");
		suspend(snapshot, item.id, "question_answered", "Need a choice");
		return thread.id;
	});
	await mutateTask(store, "kkkkkk", (item, snapshot) => suspend(snapshot, item.id, "child_completed", "Need result"));
	const [supervisor] = await run(1);
	assert.equal(supervisor.outcome, "answered", JSON.stringify(supervisor));
	const escalated = await store.load();
	assert.equal(escalated.items.get("kkkkkk")!.item.bakery?.wait?.until, "child_completed");
	assert.equal(pending(escalated).find(q => q.thread.id === question)?.recipient, "human");

	items.clear();
	await new Bakery(store).setPaused("cccccc", true);
	await mutateTask(store, "kkkkkk", item => {
		delete item.dependsOn;
		delete item.bakery!.wait;
		item.body = "FIXTURE_WAIT";
		item.bakery!.reviewed = descriptionKey(item);
	});
	const [firstTask] = await run(1);
	assert.equal(firstTask.session, supervisor.session);
	assert.equal(realpathSync(join(claims, "kkkkkk")), slot);
	assert.notEqual(firstTask.session, waiting.sessions[0]);
	for (const run of [resumed[0], firstTask]) {
		const cwd = join(claims, run.id);
		const file = SessionManager.findById(cwd, run.session!, join(home, "bakery/sessions"));
		assert.ok(file);
		assert.equal(SessionManager.open(file).getHeader()?.cwd, cwd);
	}
	assert.match(prompt(firstTask), /Bakery assignment kkkkkk.*Offline test\nFIXTURE_WAIT/s);
	add("pppppp", "FIXTURE_PAUSE");
	await store.commit(items, []);
	const [paused] = await run(1, undefined, "pppppp");
	assert.equal(paused.outcome, "paused", JSON.stringify(paused));
	assert.ok((await store.load()).items.get(paused.id)!.item.bakery?.pausedAt);
	assert.equal(git(first, "show", "main:bakery.txt"), "blue");
	assert.equal(git(first, "show", "bakery-pppppp:bakery.txt"), "green");
	await new Bakery(store).setPaused(paused.id, false);
	const [continued] = await run(1);
	assert.equal(continued.session, paused.session);
	assert.match(prompt(continued), /Resume task execution.*Recover/);
	assert.doesNotMatch(prompt(continued), /FIXTURE_PAUSE|Children:/);
	assert.equal(continued.outcome, "finished", JSON.stringify(continued));
	assert.equal(git(first, "show", "main:bakery.txt"), "green");
} finally { rmSync(root, { recursive: true, force: true }); }
