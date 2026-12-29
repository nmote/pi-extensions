import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BacklogStore, formatItem, type BacklogItem } from "../exts/backlog/store.ts";
import { mutateTask } from "../exts/backlog/task.ts";
import { checkout } from "../exts/bakery/local.ts";
import { markActive, provision, repository } from "../exts/worktrees/git.ts";
import { cleanup } from "./cleanup.ts";
import "./fixtures/proc.ts";
import { workspace } from "./workspace.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "bakery-cleanup-")));
const repo = join(dir, "root");
const store = new BacklogStore(join(dir, "items"));
const root = checkout(repo);
Object.assign(process.env, { PI_BACKLOG_DIR: store.dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Test",
	GIT_COMMITTER_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.org", GIT_COMMITTER_EMAIL: "test@example.org" });

async function assignment(id: string) {
	const item: BacklogItem = { id, title: id, assignedTo: "bakery", status: "in_progress", repos: [repo], body: "", created: "0", updated: "0" };
	await store.commit(new Map([[id, formatItem(item)]]), []);
	return item;
}

async function task(id: string, findings = false) {
	const item = await assignment(id);
	const reused = await provision(await repository(repo), `#${id}`);
	const ws = await workspace(store, item, new AbortController().signal);
	assert.equal(ws.managed.token, reused.managed.token);
	const git = checkout(ws.cwd);
	if (!findings) {
		writeFileSync(join(ws.cwd, id), id);
		git("add", id);
		git("commit", "-m", id);
	}
	async function deliver(mode: "local" | "pr" | "findings" = "local") {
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
	const reopened = await mutateTask(store, "aaaaaa", item => {
		item.status = "open";
		return item;
	});
	const next = await workspace(store, reopened, new AbortController().signal);
	assert.equal(next.base, root("rev-parse", "main"));
	assert.ok(existsSync(next.cwd));
	assert.equal(next.physical, amended.ws.physical);
	await next.release?.();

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
	assert.equal(await (await pr.deliver("pr"))(), "released worktree; kept branch");
	assert.equal(root("show", `${pr.ws.branch}:dddddd`), "dddddd");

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

	root("remote", "add", "pi", repo);
	root("update-ref", "refs/remotes/pi/stable", "main~1");
	root("remote", "set-head", "pi", "stable");
	const ws = await workspace(store, await assignment("hhhhhh"), new AbortController().signal);
	await ws.release?.();
	assert.equal(ws.target, "stable");
	assert.equal(ws.base, root("rev-parse", "main~1"));
} finally { rmSync(dir, { recursive: true, force: true }); }
