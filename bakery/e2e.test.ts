import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BacklogStore, formatItem, type BacklogItem } from "../exts/backlog/store.ts";
import { mutateTask } from "../exts/backlog/task.ts";
import { ask, pending, respond, suspend } from "../exts/backlog/threads.ts";
import { Bakery } from "./app.ts";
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

async function run(count: number, liveCosts?: Set<number>) {
	const app = new Bakery(store, opts => {
		// Force Git's shared metadata write to fail without changing sandbox policy.
		if (opts.id === "cccccc") writeFileSync(join(git(opts.cwd, "rev-parse", "--absolute-git-dir"), "index.lock"), "", { flag: "wx" });
		return launch(opts, fixture);
	});
	try {
		await new Promise<void>((done, fail) => {
			const timer = setTimeout(() => fail(new Error(JSON.stringify([app.view().notice, app.view().recent, app.view().active]))), 90_000);
			app.subscribe(() => {
				const { recent, notice, active } = app.view();
				for (const run of active) if (run.cost !== undefined) liveCosts?.add(run.cost);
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
	config("settings.json", { defaultProvider: "bakery-fixture", defaultModel: "test", retry: { enabled: false } });
	config("extensions/small-model.json", { provider: "bakery-fixture", model: "test" });
	config("extensions/auto-approve.json", { imports: ["builtin:defaults"], deny: [{ tool: "bash", pattern: "^touch denied$" }], allow: [
		{ tool: "bash", pattern: "^printf 'blue\\\\n' > bakery\\.txt && git add -- bakery\\.txt && git commit -m 'Add bakery color' -- bakery\\.txt$", allowShellOperators: true },
		{ tool: "bash", pattern: "^git status --short$" },
		{ tool: "bash", pattern: "^test -s bakery\\.txt$" },
		{ tool: "bash", pattern: "^git merge --ff-only bakery-bbbbbb$" },
	] });
	const items = new Map<string, string>();
	function add(id: string, body: string, fields: Partial<BacklogItem> = {}) {
		items.set(id, formatItem({ id, title: "Offline test", body, status: "open", repos: [first], assignedTo: "bakery",
			created: String(items.size), updated: "0", ...fields }));
	}
	add("aaaaaa", "FIXTURE_WAIT");
	add("cccccc", "FIXTURE_OK");
	add("dddddd", "FIXTURE_CHILD", { repos: [second] });
	add("bbbbbb", "FIXTURE_OK", { parent: "dddddd", repos: [second] });
	add("eeeeee", "FIXTURE_DENY");
	add("ffffff", "Unassigned", { assignedTo: undefined });
	add("gggggg", "Dropped", { status: "dropped" });
	add("hhhhhh", "Blocked", { dependsOn: ["gggggg"] });
	add("jjjjjj", "Completed", { status: "done" });
	await store.commit(items, []);
	const runs = (await run(5)).sort((a, b) => a.started - b.started);
	assert.ok(runs[1].started < runs[0].ended!, "default workers overlap");
	config("bakery.json", { repositories, maxWorkers: 1 });
	assert.deepEqual(runs.map(r => r.id).sort(), ["aaaaaa", "bbbbbb", "cccccc", "dddddd", "eeeeee"], JSON.stringify(runs));
	assert.ok(runs.find(r => r.id === "bbbbbb")!.ended! <= runs.find(r => r.id === "dddddd")!.started);
	const byId = (id: string) => runs.find(run => run.id === id)!;
	assert.equal(byId("aaaaaa").outcome, "suspended");
	assert.equal(byId("aaaaaa").cost, 0.375);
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
	await mutateTask(store, "aaaaaa", (_, snapshot) => respond(snapshot, "aaaaaa", waiting.threads![0].id, 1, "human", "answer", "blue"));
	const liveCosts = new Set<number>();
	const resumed = await run(1, liveCosts);
	assert.ok(liveCosts.has(0.375) && liveCosts.has(0.5));
	assert.equal(resumed[0].outcome, "finished", JSON.stringify(resumed));
	assert.equal(resumed[0].cost, 0.75);
	const after = await store.load();
	assert.deepEqual(after.items.get("aaaaaa")!.item.bakery!.sessions, waiting.sessions);
	for (const id of ["aaaaaa", "bbbbbb", "dddddd"]) {
		const item = after.items.get(id)!.item;
		assert.equal(item.status, "done");
		const result = item.bakery!.deliveries![0];
		assert.equal(result.commit, git(item.repos[0], "rev-parse", "main"));
		assert.match(result.cleanup!, /^removed worktree/);
		assert.ok(!existsSync(join(item.repos[0], ".worktrees/backlog", id)));
		assert.equal(git(item.repos[0], "branch", "--list", `bakery-${id}`), id === "bbbbbb" ? "bakery-bbbbbb" : "");
		assert.equal(item.bakery!.deliveries![0].branch, id === "bbbbbb" ? "bakery-bbbbbb" : "main");
		assert.equal(git(item.repos[0], "rev-list", "--count", "main"), "2");
	}
	assert.equal(git(second, "rev-parse", "main"), git(second, "rev-parse", "bakery-bbbbbb"));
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
} finally { rmSync(root, { recursive: true, force: true }); }
