import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoLabel } from "../exts/backlog/repo.ts";
import { BacklogStore, formatItem, type BacklogItem } from "../exts/backlog/store.ts";
import { Bakery } from "./app.ts";
import "./fixtures/proc.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "bakery-conflicts-")));
const repo = join(dir, "repo");
const previous = { ...process.env };

function workers() {
	const live = new Set<string>();
	const launches: string[] = [];
	const interrupted: string[] = [];
	return { live, launches, interrupted, start({ id }: { id: string }) {
		launches.push(id);
		live.add(id);
		let finish!: (outcome: "interrupted") => void;
		const done = new Promise<"interrupted">(resolve => { finish = resolve; });
		return {
			done,
			async interrupt() {
				if (live.delete(id)) interrupted.push(id);
				finish("interrupted");
			},
			async pause() {},
			async steer() {},
		};
	} };
}

async function until(app: Bakery, ready: () => boolean) {
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(JSON.stringify({
			active: app.view().active, errors: [...app.view().errors], notice: app.view().notice,
		}))), 15_000);
		const check = () => {
			if (!ready()) return;
			clearTimeout(timer);
			unsubscribe();
			resolve();
		};
		const unsubscribe = app.subscribe(check);
		check();
	});
}

const item = (id: string): BacklogItem => ({
	id, title: id, body: "", status: "open", repos: [repoLabel(repo, repo)], assignedTo: "bakery", created: id, updated: "0",
});

try {
	Object.assign(process.env, {
		HOME: dir, PI_CODING_AGENT_DIR: dir, GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.org", GIT_COMMITTER_EMAIL: "test@example.org",
	});
	for (const name of Object.keys(process.env)) if (name.startsWith("PI_SUBAGENT_") || name === "BAKERY_ID") delete process.env[name];
	mkdirSync(repo);
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
	execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "base"]);
	writeFileSync(join(dir, "bakery.json"), JSON.stringify({ maxWorkers: 2, repositories: { [repo]: { delivery: "local" } } }));
	{
		const store = new BacklogStore(join(dir, "startup-order"));
		const sync = store.sync.bind(store);
		const scheduler = join(store.dir, ".bakery", "scheduler.json");
		let calls = 0;
		store.sync = async () => {
			calls++;
			assert(!existsSync(scheduler), "startup sync precedes scheduler acquisition");
			return sync();
		};
		const state = workers();
		const app = new Bakery(store, state.start);
		try {
			await app.start();
			assert.equal(calls, 1);
			assert.ok(existsSync(scheduler));
		} finally { await app.quit(); }
		assert.equal(calls, 1);
		assert.equal(state.launches.length, 0);
		assert(!existsSync(scheduler));
	}
	{
		const store = new BacklogStore(join(dir, "startup-failure"));
		process.env.PI_BACKLOG_DIR = store.dir;
		const source = join(store.dir, "sync", "00000000-0000-0000-0000-000000000001");
		mkdirSync(source, { recursive: true });
		writeFileSync(join(source, "000001.jsonl"), '{"version":1');
		writeFileSync(join(store.dir, "cccccc.md"), formatItem(item("cccccc")));
		const state = workers();
		const app = new Bakery(store, state.start);
		try {
			await assert.rejects(app.start(), /incomplete backlog bootstrap/i);
			assert(existsSync(join(store.dir, "cccccc.md")));
			assert.equal(state.launches.length, 0, "incomplete bootstrap cannot dispatch work");
			assert(!existsSync(join(store.dir, ".bakery", "scheduler.json")), "incomplete bootstrap cannot acquire the scheduler");
		} finally { await app.quit().catch(() => {}); }
	}
	{
		const store = new BacklogStore(join(dir, "active"));
		process.env.PI_BACKLOG_DIR = store.dir;
		await store.commit(new Map(["aaaaaa", "bbbbbb"].map(id => [id, formatItem(item(id))])), []);
		const peer = new BacklogStore(join(dir, "peer"));
		cpSync(join(store.dir, "sync"), join(peer.dir, "sync"), { recursive: true });
		await peer.commit(new Map([["aaaaaa", formatItem({ ...item("aaaaaa"), title: "Remote edit" })]]), []);
		const state = workers();
		const app = new Bakery(store, state.start);
		try {
			await app.start();
			await until(app, () => state.live.size === 2);
			assert.deepEqual([...state.launches].sort(), ["aaaaaa", "bbbbbb"]);
			cpSync(join(peer.dir, "sync"), join(store.dir, "sync"), { recursive: true, force: false });
			assert.equal((await store.sync()).conflicts.length, 1);
			await until(app, () => app.view().errors.has("aaaaaa"));
			assert.match(app.view().errors.get("aaaaaa")!, /conflict/);
			assert.deepEqual(state.interrupted, ["aaaaaa"]);
			assert(!state.live.has("aaaaaa"));
			assert(state.live.has("bbbbbb"), "unrelated work remains running");
			assert(!app.view().errors.has("bbbbbb"));
		} finally { await app.quit(); }
		assert.equal(state.live.size, 0);
	}
} finally {
	process.env = previous;
	rmSync(dir, { recursive: true, force: true });
}
