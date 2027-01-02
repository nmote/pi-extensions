import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BacklogStore, formatItem, type BacklogItem } from "../exts/backlog/store.ts";
import { mutateTask } from "../exts/backlog/task.ts";
import { checkout, pin } from "../exts/bakery/local.ts";
import { markActive, provision, repository } from "../exts/worktrees/git.ts";
import { cleanup } from "./cleanup.ts";
import "./fixtures/proc.ts";
import { injectBlocked } from "./fixtures/blocked.ts";
import { workspace } from "./workspace.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "bakery-cleanup-")));
const repo = join(dir, "root");
const store = new BacklogStore(join(dir, "items"));
const root = checkout(repo);
Object.assign(process.env, { PI_CODING_AGENT_DIR: dir, PI_BACKLOG_DIR: store.dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Test",
	GIT_COMMITTER_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.org", GIT_COMMITTER_EMAIL: "test@example.org" });

async function assignment(id: string, parent?: string) {
	const item: BacklogItem = { id, parent, title: id, assignedTo: "bakery", status: "in_progress", repos: [repo], body: "", created: "0", updated: "0" };
	await store.commit(new Map([[id, formatItem(item)]]), []);
	return item;
}

async function task(id: string, findings = false, parent?: string) {
	const item = await assignment(id, parent);
	const reused = await provision(await repository(repo), `#${id}`, parent && `bakery-${parent}`);
	const ws = await workspace(store, item, new AbortController().signal);
	assert.equal(ws.managed.token, reused.managed.token);
	const git = checkout(ws.cwd);
	if (!findings) {
		writeFileSync(join(ws.cwd, id), id);
		git("add", id);
		git("commit", "-m", id);
	}
	async function deliver(mode: "local" | "pr" | "findings" | "branch" = "local") {
		const commit = git("rev-parse", "HEAD");
		if (mode === "local") root("merge", "--ff-only", ws.branch);
		await mutateTask(store, id, current => {
			current.status = "done";
			current.bakery!.sessions = [ws.session];
			const code = mode === "findings" ? {} : { commit, branch: mode === "local" ? "main" : ws.branch };
			current.bakery!.deliveries = [{ ...code, repo, summary: id, validation: id, at: "1" }];
		});
		await ws.release?.();
		return async () => {
			await cleanup(store, item, ws, mode);
			const latest = (await store.load()).items.get(id)!.item;
			assert.equal(latest.status, "done");
			return latest.bakery!.deliveries![0].cleanup!;
		};
	}
	return { git, ws, deliver };
}

try {
	writeFileSync(join(dir, "bakery.json"), JSON.stringify({ repositories: { [repo]: { delivery: "local" } } }));
	mkdirSync(repo);
	root("init", "-b", "main");
	root("commit", "--allow-empty", "-m", "base");
	const amended = await task("aaaaaa");
	amended.git("commit", "--amend", "-m", "updated");
	writeFileSync(join(repo, "aaaaaa"), "other");
	root("add", "aaaaaa");
	root("commit", "-m", "advance");
	assert.throws(() => amended.git("rebase", "main"));
	writeFileSync(join(amended.ws.cwd, "aaaaaa"), "resolved");
	amended.git("add", "aaaaaa");
	amended.git("-c", "core.editor=true", "rebase", "--continue");
	const clean = await amended.deliver();
	// Provisioning must not preempt Bakery's branch cleanup between worker exit and shutdown.
	await assignment("nnnnnn");
	await provision(await repository(repo), "#nnnnnn");
	assert.ok(existsSync(amended.ws.cwd));
	assert.equal(await clean(), "released worktree and local branch");
	assert.ok(!existsSync(amended.ws.cwd));
	assert.equal(checkout(amended.ws.physical)("branch", "--show-current"), "");
	assert.equal(root("branch", "--list", amended.ws.branch), "");
	async function reopen(id: string) {
		const reopened = await mutateTask(store, id, item => {
			item.status = "open";
			return item;
		});
		return workspace(store, reopened, new AbortController().signal);
	}
	writeFileSync(join(dir, "bakery.json"), JSON.stringify({ repositories: { [repo]: { delivery: "local", supervision: "autonomous" } } }));
	const next = await reopen("aaaaaa");
	assert.deepEqual((await store.load()).items.get("aaaaaa")!.item.bakery!.policy, { mode: "supervised", source: "default" });
	assert.equal(next.base, root("rev-parse", "main"));
	assert.ok(existsSync(next.cwd));
	assert.equal(next.physical, amended.ws.physical);
	await next.release?.();

	const child = await task("pppppp", false, "aaaaaa");
	writeFileSync(join(repo, ".git/info/exclude"), "build\n", { flag: "a" });
	writeFileSync(join(child.ws.cwd, "build"), "warm");
	const stamp = () => statSync(join(child.ws.physical, "aaaaaa"), { bigint: true }).mtimeNs;
	const before = stamp();
	const tip = child.git("rev-parse", "HEAD");
	pin(repo, "handoffs", tip);
	assert.equal(await (await child.deliver("branch"))(), "released worktree and child branch");
	assert.equal(root("branch", "--list", child.ws.branch), "");
	const parent = checkout(next.cwd);
	parent("commit", "--allow-empty", "-m", "diverge");
	parent("cherry-pick", tip);
	assert.equal(root("rev-list", "-1", tip, "--not", "--branches"), tip);
	const pending = await task("vvvvvv", false, "aaaaaa");
	assert.equal(pending.ws.physical, child.ws.physical);
	pin(repo, "handoffs", pending.git("rev-parse", "HEAD"));
	assert.equal(await (await pending.deliver("branch"))(), "released worktree and child branch");
	const research = await task("qqqqqq", true, "aaaaaa");
	assert.equal(research.ws.physical, child.ws.physical);
	assert.equal(readFileSync(join(research.ws.cwd, "build"), "utf8"), "warm");
	assert.equal(stamp(), before);
	assert.equal(root("show", `refs/bakery/handoffs/${tip}:pppppp`), "pppppp");
	assert.equal(await (await research.deliver("findings"))(), "released worktree and child branch");
	assert.equal(root("branch", "--list", research.ws.branch), "");
	checkout(next.cwd)("commit", "--allow-empty", "-m", "parent advance");
	const resumed = await reopen("pppppp");
	assert.equal(root("rev-parse", resumed.branch), tip);
	assert.equal(resumed.base, tip);
	await resumed.release?.();
	const fresh = await reopen("qqqqqq");
	assert.equal(root("rev-parse", fresh.branch), root("rev-parse", next.branch));
	await fresh.release?.();

	const modified = await task("ssssss", true, "aaaaaa");
	modified.git("commit", "--allow-empty", "-m", "unexpected work");
	assert.match(await (await modified.deliver("findings"))(), /skipped: Worktree changed/);
	assert.equal(root("log", "-1", "--format=%s", modified.ws.branch), "unexpected work");

	const unpinned = await task("rrrrrr", false, "aaaaaa");
	const failed = await unpinned.deliver("branch");
	const reason = await failed();
	assert.match(reason, /kept branch: .*handoff/);
	pin(repo, "handoffs", root("rev-parse", unpinned.ws.branch));
	assert.equal(await failed(), reason);
	assert.equal(root("show", `${unpinned.ws.branch}:rrrrrr`), "rrrrrr");

	const active = await task("bbbbbb");
	const attempt = await active.deliver();
	const release = await markActive(active.ws.cwd);
	assert.match(await attempt(), /skipped: in use by Pi/);
	await release!();
	assert.match(await attempt(), /skipped/);
	assert.ok(existsSync(active.ws.cwd));
	active.git("switch", "--detach");
	const occupied = await task("gggggg");
	assert.ok(!existsSync(active.ws.cwd));
	assert.equal(occupied.ws.physical, active.ws.physical);
	const check = await occupied.deliver();
	const cwd = process.cwd();
	try {
		process.chdir(occupied.ws.cwd);
		assert.match(await check(), /^skipped: .*in use/);
	} finally { process.chdir(cwd); }

	const unrelated = await task("cccccc");
	unrelated.git("switch", "--detach");
	unrelated.git("commit", "--allow-empty", "-m", "unrelated");
	unrelated.git("switch", unrelated.ws.branch);
	unrelated.git("commit", "--amend", "-m", "updated");
	assert.equal(await (await unrelated.deliver())(), "released worktree and local branch");

	const unlanded = await task("jjjjjj");
	const verify = await unlanded.deliver();
	root("reset", "--hard", "HEAD~1");
	assert.match(await verify(), /^skipped:/);
	assert.equal(unlanded.git("branch", "--show-current"), unlanded.ws.branch);
	assert.equal(root("show", `${unlanded.ws.branch}:jjjjjj`), "jjjjjj");

	const pr = await task("dddddd");
	const restacked = pr.git("commit-tree", "HEAD^{tree}", "-m", "restack");
	pr.git("reset", "--hard", restacked);
	pin(repo, "handoffs", restacked);
	assert.equal(await (await pr.deliver("pr"))(), "released worktree; kept branch");
	assert.equal(root("rev-parse", pr.ws.branch), restacked);
	root("branch", "-D", pr.ws.branch);
	const review = (await store.load()).items.get("dddddd")!.item;
	review.status = "in_review"; // Legacy review with a released workspace.
	const followUp = await workspace(store, review, new AbortController().signal, "pr");
	assert.equal(checkout(followUp.cwd)("rev-parse", "HEAD"), restacked);
	assert.notEqual(followUp.session, pr.ws.session, "missing transcript starts a fresh session");
	await followUp.release?.();

	const findings = await task("kkkkkk", true);
	assert.equal(await (await findings.deliver("findings"))(), "released worktree; kept branch");
	assert.equal(root("rev-parse", findings.ws.branch), findings.ws.base);

	const legacy = join(repo, ".worktrees/backlog/mmmmmm");
	root("worktree", "add", "--detach", legacy, "main");
	writeFileSync(join(checkout(legacy)("rev-parse", "--absolute-git-dir"), "pi-worktree"), `#mmmmmm\n${randomUUID()}`);
	const old = await task("mmmmmm");
	assert.equal(await (await old.deliver())(), "removed worktree and local branch");
	assert.ok(!existsSync(legacy));

	const interrupted = await task("ffffff");
	const retry = await interrupted.deliver();
	rmSync(interrupted.ws.cwd);
	root("worktree", "remove", interrupted.ws.physical);
	await provision(await repository(repo), "#ffffff");
	interrupted.git("switch", interrupted.ws.branch);
	assert.match(await retry(), /skipped: Worktree changed/);
	assert.ok(existsSync(interrupted.ws.cwd));

	const changed = await task("eeeeee");
	const stale = await changed.deliver();
	changed.git("commit", "--allow-empty", "-m", "follow-up");
	assert.match(await stale(), /skipped: Worktree changed/);
	assert.equal(changed.git("log", "-1", "--format=%s"), "follow-up");

	const guarded = await task("wwwwww");
	const guardedAttempt = await guarded.deliver();
	const blocked = new Map([[guarded.ws.managed.name.slice(1), "synthetic conflict"]]);
	const restore = injectBlocked(blocked);
	try {
		await assert.rejects(guardedAttempt(), /synthetic conflict/);
		assert.ok(existsSync(guarded.ws.cwd), "conflicted cleanup keeps the worktree claim");
	} finally { restore(); }
	assert.match(await guardedAttempt(), /^released worktree/);
	assert.ok(!existsSync(guarded.ws.cwd));

	root("remote", "add", "pi", repo);
	root("update-ref", "refs/remotes/pi/stable", "main~1");
	root("remote", "set-head", "pi", "stable");
	const ws = await workspace(store, await assignment("hhhhhh"), new AbortController().signal);
	await ws.release?.();
	assert.equal(ws.target, "stable");
	assert.equal(ws.base, root("rev-parse", "main~1"));
} finally { rmSync(dir, { recursive: true, force: true }); }
