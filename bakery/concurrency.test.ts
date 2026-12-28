import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BacklogStore, formatItem } from "../exts/backlog/store.ts";
import { mutateTask } from "../exts/backlog/task.ts";
import { Bakery } from "./app.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "bakery-slots-")));
const repo = join(home, "capped"), other = join(home, "other");
const store = new BacklogStore(join(home, "backlog"));
const [parent, a1, a2, b1, b2] = ["aaaaaa", "bbbbbb", "cccccc", "dddddd", "eeeeee"];
const live = new Set<string>();
const starts: string[] = [];
const app = new Bakery(store, ({ id }) => {
	starts.push(id);
	live.add(id);
	let stop!: () => void;
	return {
		done: new Promise<"interrupted">(resolve => { stop = () => resolve("interrupted"); }),
		async interrupt() { live.delete(id); stop(); },
		async pause() {}, async steer() {},
	};
});

async function until(ready: () => boolean) {
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(JSON.stringify([starts, ...app.view().errors]))), 15_000);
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

try {
	Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: home, PI_BACKLOG_DIR: store.dir });
	delete process.env.BAKERY_ID;
	const config = join(home, "bakery.json");
	const repositories = { [repo]: { delivery: "local", maxWorkers: 1 }, [other]: { delivery: "local" } };
	writeFileSync(config, JSON.stringify({ maxWorkers: 2, repositories }));
	for (const cwd of [repo, other]) {
		execFileSync("git", ["init", "-qb", "main", cwd]);
		execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "base"], { cwd });
	}
	await store.commit(new Map([parent, a1, a2, b1, b2].map(id => [id, formatItem({
		id, title: id, status: "open", repos: [id === b1 || id === b2 ? "~/other" : "~/capped"], created: id, updated: id, body: "", assignedTo: "bakery",
		parent: id === parent ? undefined : parent,
	})])), []);
	await app.start();
	await until(() => live.size === 2);
	assert.deepEqual(live, new Set([a1, b1]));
	assert.equal(app.view().active.length, 2, "global limit holds back b2");
	repositories[repo].maxWorkers = 2;
	writeFileSync(config, JSON.stringify({ maxWorkers: 4, repositories }));
	app.interrupt(b1);
	await until(() => live.has(b2));
	assert.deepEqual(live, new Set([a1, b2]), "startup cap still applies to the running worker");
	app.interrupt(a1);
	await until(() => live.has(a2));
	assert.deepEqual(live, new Set([b2, a2]));
	assert.match(app.view().errors.get(a1)!, /Interrupted/);
	app.retry(a1);
	app.interrupt(a2);
	await until(() => live.has(a1));
	assert.deepEqual(starts.slice(2), [b2, a2, a1]);
	app.retry(b1);
	assert.deepEqual([...app.view().errors.keys()], [a2]);
	await mutateTask(store, a1, item => { item.parent = b2; });
	await until(() => app.view().errors.has(a1));
	assert.match(app.view().errors.get(a1)!, /Active ancestor/);
	await until(() => live.has(b1));
	assert.deepEqual(live, new Set([b1, b2]));
} finally {
	await app.quit();
	rmSync(home, { recursive: true, force: true });
}
assert.equal(live.size, 0);
assert.equal(app.view().active.length, 0);
