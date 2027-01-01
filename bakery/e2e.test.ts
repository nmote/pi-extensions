import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { readCosts } from "../exts/backlog/costs.ts";
import { runBacklogOperations } from "../exts/backlog/operations.ts";
import { BacklogStore, formatItem, type BacklogItem } from "../exts/backlog/store.ts";
import { mutateTask } from "../exts/backlog/task.ts";
import { pending, respond, suspend, takeUpdates } from "../exts/backlog/threads.ts";
import { parseHeader } from "./protocol.ts";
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

const interactive = { cwd: first, interactive: true, sessionId: "operator" };

function legacyQuestion(author: string, id: string, text: string, kind: "question" | "guidance_change" = "question") {
	return { id, kind, messages: [{ author, action: "ask" as const, text, at: new Date().toISOString() }] };
}

function prompt(run: Run) {
	return run.activity.find(a => a.kind === "bakery" && ["assignment", "resume"].includes(parseHeader(run.id, a.text)?.kind ?? ""))?.text ?? "";
}

async function run(count: number, { liveCosts, pauseAfterTool, steer }: {
	liveCosts?: Set<number>; pauseAfterTool?: string; steer?: string[];
} = {}) {
	const initial = git(second, "rev-parse", "main");
	const app = new Bakery(store, opts => {
		if (opts.cwd.startsWith(second + "/")) assert.equal(git(second, "rev-parse", "main"), initial, "only the root can land");
		// Force Git's shared metadata write to fail without changing sandbox policy.
		if (opts.id === "cccccc") writeFileSync(join(git(opts.cwd, "rev-parse", "--absolute-git-dir"), "index.lock"), "", { flag: "wx" });
		return launch(opts, fixture);
	}, async () => { throw new Error("offline"); });
	try {
		await new Promise<void>((done, fail) => {
			const timer = setTimeout(() => fail(new Error(JSON.stringify([app.view().notice, app.view().recent, app.view().active]))), 90_000);
			app.subscribe(() => {
				const { recent, notice, active } = app.view();
				if (steer && steer.every(id => active.find(r => r.id === id)?.activity.some(a => a.kind === "tool" && a.name === "message" && a.status === "success"))) {
					void runBacklogOperations(store, steer.flatMap(id => [
						...[1, 2, 3].map(n => ({ action: "message" as const, id, text: `Update ${n} for ${id}` })),
						{ action: "message" as const, id, text: `Report progress ${id}`, needsReply: true },
					]), interactive).catch(fail);
					steer = undefined;
				}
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
	const repositories = { [first]: { delivery: "local" }, [second]: { delivery: "local", maxWorkers: 1 } };
	writeFileSync(join(home, "APPEND_SYSTEM.md"), "Fixture global instructions");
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
	// Outstanding human decisions on a legacy child must survive the migration.
	add("nnnnnn", "FIXTURE_LEAF", { parent: "bbbbbb", repos: [second], bakery: { threads: [
		legacyQuestion("nnnnnn", "color", "Next color?", "guidance_change"),
		legacyQuestion("nnnnnn", "final", "Finalize?", "guidance_change"),
	] } });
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
	assert.equal((await readCosts(store)).get("aaaaaa"), 0.375);
	assert.match(byId("cccccc").outcome!, /index\.lock/);
	assert.equal(git(first, "rev-parse", "bakery-cccccc"), git(first, "rev-parse", "main"));
	assert.equal(byId("eeeeee").outcome, "suspended", JSON.stringify(runs));
	assert.ok(!existsSync(join(first, ".worktrees/backlog/eeeeee/denied")));
	const before = await store.load();
	assert.equal(before.items.get("cccccc")!.item.status, "in_progress");
	assert.equal(before.items.get("cccccc")!.item.bakery?.deliveries, undefined);
	const waiting = before.items.get("aaaaaa")!.item.bakery!;
	assert.deepEqual(waiting.wait, { reason: "Need color" });
	assert.equal(waiting.sessions?.length, 1);
	assert.equal(byId("aaaaaa").session, waiting.sessions[0]);
	const claims = join(first, ".worktrees/backlog");
	const slot = realpathSync(join(claims, "aaaaaa"));
	const initial = prompt(byId("dddddd"));
	assert.match(initial, /#dddddd assignment.*Offline test\nFIXTURE_PARENT/s);
	assert.doesNotMatch(initial, /Children:|Read the item|needsReply|guidance_change/);
	assert.ok(initial.indexOf("FIXTURE_PARENT") < initial.indexOf("Branch:"));
	await runBacklogOperations(store, [{ action: "message", id: "dddddd", text: "Wait for the next checkpoint" }], interactive);
	const [dispatch] = await run(1);
	assert.equal(dispatch.outcome, "suspended", JSON.stringify(dispatch));
	assert.match(prompt(dispatch), /resume.*Wait for the next checkpoint/s);
	assert.equal(dispatch.session, byId("dddddd").session);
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
		const thread = answer === "green" ? "color" : "final";
		await mutateTask(store, "nnnnnn", (_, state) => respond(state, "nnnnnn", thread, 1, "human", "answer", answer));
		const next = await run(chain.length);
		assert.deepEqual(next.map(r => r.id), chain, JSON.stringify(next));
		for (const run of next) {
			assert.equal(parseHeader(run.id, prompt(run))?.kind, "resume");
			assert.doesNotMatch(prompt(run), /Bakery assignment|Children:|Current description|FIXTURE_/);
		}
		assert.match(prompt(next[0]), new RegExp(`answered by human: ${answer}`));
		assert.doesNotMatch(prompt(next[2]), /Wait for the next checkpoint/);
		assert.equal(next[2].session, dispatch.session);
		const handoff = prompt(next[2]);
		assert.match(handoff, answer === "green" ? /Child bbbbbb checkpoint.*Commit: .*section: "checkpoints"/s : /Child bbbbbb done.*Commit: .*section: "deliveries"/s);
		assert.match(handoff, /Summary: Delivered color/);
		assert.doesNotMatch(handoff, /test -s bakery\.txt|Merge the local commit/);
		assert.ok(next.every(r => r.outcome === (answer === "finalize" ? "finished" : "suspended")), JSON.stringify(next));
	}
	await mutateTask(store, "aaaaaa", (item, snapshot) => {
		item.title = "Edited task";
		item.body = "FIXTURE_WAIT revised";
		respond(snapshot, "aaaaaa", waiting.threads![0].id, 1, "human", "answer", "blue");
	});
	const liveCosts = new Set<number>();
	const resumed = await run(1, { liveCosts });
	assert.ok(liveCosts.has(0.375) && liveCosts.has(0.5));
	assert.equal(resumed[0].outcome, "finished", JSON.stringify(resumed));
	assert.equal(resumed[0].cost, 0.75);
	assert.equal((await readCosts(store)).get("aaaaaa"), 0.75, "resuming counts only new usage");
	assert.match(prompt(resumed[0]), /resume.*Need color.*Edited task\nFIXTURE_WAIT revised.*Which color\?.*answered by human: blue/s);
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
		assert.equal(git(item.repos[0], "branch", "--list", `bakery-${id}`), "");
		assert.equal(result.branch, item.parent ? `bakery-${id}` : "main");
		if (item.parent) assert.equal(git(second, "rev-parse", `refs/bakery/handoffs/${result.commit}`), result.commit);
		assert.equal(git(item.repos[0], "rev-list", "--count", "main"), id === "aaaaaa" ? "2" : "3");
	}
	for (const id of ["ffffff", "gggggg", "hhhhhh", "jjjjjj"]) assert.equal(formatItem(after.items.get(id)!.item), items.get(id));

	items.clear();
	add("kkkkkk", "FIXTURE_SUPERVISOR", { status: "in_progress", dependsOn: ["gggggg"], bakery: { wait: { reason: "Need result" } } });
	add("mmmmmm", "Child", { parent: "kkkkkk", bakery: { threads: [legacyQuestion("mmmmmm", "choice", "Choose an interface")] } });
	await store.commit(items, []);
	await mutateTask(store, "mmmmmm", (item, snapshot) => assert(suspend(snapshot, item.id, "Need a choice")));
	const [supervisor] = await run(1);
	assert.equal(supervisor.outcome, "suspended", JSON.stringify(supervisor));
	assert.match(prompt(supervisor), /#kkkkkk assignment.*FIXTURE_SUPERVISOR/s);
	assert.match(prompt(supervisor), /gggggg/);
	const deferred = await store.load();
	const data = deferred.items.get("kkkkkk")!.item.bakery!;
	assert.equal(data.wait?.reason, "Need guidance");
	assert.equal(pending(deferred).find(q => q.origin === "mmmmmm")?.recipient, "kkkkkk");
	assert.equal(realpathSync(join(claims, "kkkkkk")), slot);
	assert.notEqual(supervisor.session, waiting.sessions[0]);
	for (const run of [resumed[0], supervisor]) {
		const cwd = join(claims, run.id);
		const file = SessionManager.findById(cwd, run.session!, join(home, "bakery/sessions"));
		assert.ok(file);
		const session = SessionManager.open(file);
		assert.equal(session.getHeader()?.cwd, cwd);
		const branch = session.getBranch();
		const activations = branch.filter(entry => {
			if (entry.type !== "custom" || entry.customType !== "autonomous") return false;
			const state = entry.data as { id: string; armed?: boolean; stopped?: string };
			return state.id === run.id && !state.armed && !state.stopped;
		});
		assert.equal(activations.length, run === supervisor ? 1 : 2);
		assert.ok(!branch.some(entry => entry.type === "custom_message" && entry.customType === "autonomy-nudge"));
	}

	items.clear();
	await new Bakery(store).setPaused("cccccc", true);
	await mutateTask(store, "kkkkkk", item => { delete item.dependsOn; });
	add("pppppp", "FIXTURE_PAUSE", { rigor: "thorough" });
	await store.commit(items, []);
	const [paused] = await run(1, { pauseAfterTool: "pppppp" });
	assert.equal(paused.id, "pppppp", "a seen question does not redispatch its supervisor on restart");
	assert.equal(paused.outcome, "paused", JSON.stringify(paused));
	assert.ok((await store.load()).items.get(paused.id)!.item.bakery?.pausedAt);
	assert.equal(git(first, "show", "main:bakery.txt"), "blue");
	assert.equal(git(first, "show", "bakery-pppppp:bakery.txt"), "green");
	await runBacklogOperations(store, [{ action: "message", id: paused.id, text: "Validate before finishing" }], interactive);
	await new Bakery(store).setPaused(paused.id, false);
	const [continued] = await run(1);
	assert.equal(continued.session, paused.session);
	assert.match(prompt(continued), /resume.*Pause lifted.*Validate before finishing/s);
	assert.doesNotMatch(prompt(continued), /FIXTURE_PAUSE|Children:/);
	assert.equal(continued.outcome, "finished", JSON.stringify(continued));
	assert.equal(git(first, "show", "main:bakery.txt"), "green");

	await mutateTask(store, "kkkkkk", (_, snapshot) => respond(snapshot, "kkkkkk", data.threads![0].id, 1, "human", "answer", "Use JSON"));
	const [awake] = await run(1);
	assert.equal(awake.session, supervisor.session);
	assert.match(prompt(awake), /resume.*Need guidance.*thread choice.*Reply required.*Choose an interface/s);
	assert.equal(awake.outcome, "suspended", JSON.stringify(awake));
	const relayed = await store.load();
	assert.ok(!pending(relayed).some(q => q.origin === "mmmmmm"));
	assert.equal(relayed.items.get("kkkkkk")!.item.bakery?.wait?.reason, "Await child");
	await new Bakery(store).setPaused("kkkkkk", true);

	// Removing an independent child leaves the supervisor and requester stuck.
	items.clear();
	add("rrrrrr", "FIXTURE_RECOVERY");
	add("ssssss", "Requester", { parent: "rrrrrr", bakery: { threads: [legacyQuestion("ssssss", "interface", "Which interface?")] } });
	add("tttttt", "Escape", { parent: "rrrrrr" });
	await store.commit(items, []);
	await mutateTask(store, "ssssss", (item, snapshot) => {
		assert(suspend(snapshot, item.id, "Need decision"));
	});
	await mutateTask(store, "rrrrrr", (item, snapshot) => {
		takeUpdates(snapshot, item.id);
		assert(suspend(snapshot, item.id, "Need escape"));
	});
	await store.commit(new Map(), ["tttttt"]);
	const [recovered] = await run(1);
	assert.equal(recovered.id, "rrrrrr");
	assert.match(prompt(recovered), /Wait deadlock: rrrrrr awaits child ssssss.*rrrrrr/);
	assert.equal(recovered.outcome, "suspended", JSON.stringify(recovered));
	assert.equal(pending(await store.load()).find(q => q.origin === "rrrrrr")?.recipient, "human");

	items.clear();
	config("bakery.json", { repositories, maxWorkers: 2 });
	add("vvvvvv", "FIXTURE_RECOVERY");
	const children = ["wwwwww", "xxxxxx"];
	for (const id of children) add(id, "FIXTURE_STEER", { parent: "vvvvvv" });
	await store.commit(items, []);
	const steered = await run(3, { steer: children });
	assert.ok(steered.every(r => r.outcome === "suspended"), JSON.stringify(steered));
	const supervisorPrompt = prompt(steered.find(r => r.id === "vvvvvv")!);
	for (const id of children) {
		assert.ok(supervisorPrompt.includes(`Message from ${id}`));
		const child = steered.find(r => r.id === id)!;
		const updates = child.activity.flatMap(a => a.kind === "bakery" && parseHeader(id, a.text)?.kind === "steer" ? [a.text] : []);
		assert.deepEqual(updates.map(text => text.match(/Update \d|Report progress/g)), [["Update 1"], ["Update 2"], ["Update 3"], ["Report progress"]]);
		const threadId = (await store.load()).items.get(id)!.item.bakery!.threads!.find(t => t.messages[0].text === `Report progress ${id}`)!.id;
		const read = await runBacklogOperations(store, [{ action: "read", id, threadId }], { cwd: first });
		assert.match(read.join("\n"), new RegExp(`Report progress ${id}.*Still working ${id}`, "s"));
	}

	const base = git(first, "rev-parse", "main");
	await runBacklogOperations(store, [{
		action: "add", title: "FIXTURE_THOROUGH", assignedTo: "bakery", rigor: "thorough",
		body: "Independently reviewed plan: checkpoint blue, ask for the final color, then deliver it. Validate and review each color.",
	}], interactive);
	const [increment] = await run(1);
	const { id } = increment;
	assert.equal(increment.outcome, "suspended", JSON.stringify(increment));
	assert.match(prompt(increment), /Independently reviewed plan:/);
	const checkpoint = git(first, "rev-parse", "main");
	const snapshot = await store.load();
	const progress = snapshot.items.get(id)!.item.bakery!;
	assert.equal(progress.checkpoints?.[0].accepted, checkpoint);
	assert.equal(progress.checkpoints?.[0].summary, "Verified blue independently");
	assert.equal(git(first, "show", "main:bakery.txt"), "blue");
	const question = pending(snapshot).find(q => q.origin === id)!;
	assert.equal(question.recipient, "human");
	await mutateTask(store, id, (_, state) => respond(state, id, question.thread.id, 1, "human", "answer", "green"));
	const [final] = await run(1);
	assert.equal(final.outcome, "finished", JSON.stringify(final));
	assert.equal(final.session, increment.session);
	for (const run of [increment, final]) {
		assert.equal(run.activity.filter(a => a.kind === "tool" && a.name === "subagent").length, 1, "only the implementation needs review");
	}
	assert.match(prompt(final), /resume.*answered by human: green/s);
	const delivered = (await store.load()).items.get(id)!.item.bakery!;
	assert.equal(delivered.checkpoints?.length, 1);
	assert.equal(delivered.deliveries?.[0].summary, "Verified green independently");
	assert.equal(git(first, "show", "main:bakery.txt"), "green");
	assert.equal(git(first, "rev-list", "--count", `${base}..main`), "2");

	config("bakery.json", { repositories, maxWorkers: 1 });
	items.clear();
	add("zzzzzz", `FIXTURE_CROSS ${JSON.stringify([second, first])}`, { repos: [first, join(root, "label")] });
	await store.commit(items, []);
	const beforeA = git(first, "rev-parse", "main"), beforeB = git(second, "rev-parse", "main");
	const [parent, library] = await run(2);
	assert.equal(parent.outcome, "suspended", JSON.stringify(parent));
	assert.equal(library.outcome, "finished", JSON.stringify(library));
	const partial = await store.load();
	const child = partial.items.get(library.id)!.item;
	assert.equal(child.parent, parent.id);
	assert.deepEqual(child.repos, [second, first]);
	const landedB = git(second, "rev-parse", "main");
	assert.equal(git(second, "rev-parse", "main^"), beforeB);
	assert.equal(child.bakery?.deliveries?.[0].commit, landedB);
	assert.match(child.bakery!.deliveries![0].cleanup!, /local branch/);
	assert.equal(partial.items.get(parent.id)!.item.status, "in_progress");
	assert.equal(git(first, "rev-parse", "main"), beforeA);
	assert.equal(git(join(first, ".worktrees/backlog", parent.id), "rev-parse", "HEAD"), beforeA);
	const [consumer] = await run(1);
	assert.equal(consumer.session, parent.session);
	assert.match(prompt(consumer), new RegExp(`Child ${child.id} done:.*${landedB}.*do not integrate`, "s"));
	assert.equal(consumer.outcome, "finished", JSON.stringify(consumer));
	const complete = await store.load();
	assert.equal(complete.items.get(parent.id)!.item.bakery?.integrations, undefined);
	assert.deepEqual(complete.items.get(child.id)!.item, child);
	assert.equal(git(second, "rev-parse", "main"), landedB);
	assert.equal(git(first, "rev-parse", "main^"), beforeA);

	config("bakery.json", { repositories: { ...repositories, [second]: { delivery: "pr" } }, maxWorkers: 1 });
	items.clear();
	add("111111", "FIXTURE_PR_ROOT", { repos: [second] });
	add("222222", "FIXTURE_PR_CHILD", { repos: [second], parent: "111111" });
	await store.commit(items, []);
	const published = await run(2);
	assert.deepEqual(published.map(r => [r.id, r.outcome]), [["222222", "finished"], ["111111", "suspended"]], JSON.stringify(published));
	const owner = async () => (await store.load()).items.get("111111")!.item;
	assert.equal((await owner()).status, "in_review");
	assert.ok(!existsSync(join(second, ".worktrees/backlog/222222")));
	assert.ok(existsSync(join(second, ".worktrees/backlog/111111")));
	items.clear();
	add("333333", "FIXTURE_DEPENDENT", { title: "[non-code] Check review", dependsOn: ["111111"] });
	await store.commit(items, []);
	const [dependent] = await run(1);
	assert.equal(dependent.id, "333333", "review stays idle across restart and satisfies dependencies");
	assert.equal(dependent.outcome, "finished", JSON.stringify(dependent));
	await runBacklogOperations(store, [{ action: "message", id: "111111", text: "Request revision" }], interactive);
	const [revision] = await run(1);
	assert.equal(revision.outcome, "suspended", JSON.stringify(revision));
	assert.equal((await owner()).status, "in_review");
	assert.equal((await store.load()).items.get("222222")!.item.status, "in_review");
	const revised = await run(2);
	assert.deepEqual(revised.map(r => r.session), published.map(r => r.session), JSON.stringify(revised));
	assert.deepEqual(revised.map(r => r.outcome), ["finished", "suspended"], JSON.stringify(revised));
	const review = await owner();
	assert.equal(review.status, "in_review");
	assert.equal(review.bakery!.pullRequests!.length, 1);
	assert.equal(review.bakery!.deliveries!.length, 1);
	assert.equal(review.bakery!.checkpoints!.length, 1);
	assert.equal(git(second, "show", "bakery-111111:bakery.txt"), "blue");
	assert.equal(git(second, "rev-parse", "main"), landedB);
	await runBacklogOperations(store, [{ action: "message", id: review.id, text: "Verify merge" }], interactive);
	const [merged] = await run(1);
	assert.equal(merged.outcome, "finished", JSON.stringify(merged));
	assert.ok(!existsSync(join(second, ".worktrees/backlog/111111")));
	const lookup = await runBacklogOperations(store, [{ action: "list", pr: "owner/repo#1" }], interactive);
	assert.match(lookup.join("\n"), /111111.*done/);
} finally { rmSync(root, { recursive: true, force: true }); }
