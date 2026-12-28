import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BacklogStore, formatItem } from "../exts/backlog/store.ts";
import { mutateTask } from "../exts/backlog/task.ts";
import { Bakery } from "./app.ts";

const repo = realpathSync(mkdtempSync(join(tmpdir(), "bakery-slots-")));
const store = new BacklogStore(join(repo, "backlog"));
const [parent, a, b, c] = ["aaaaaa", "bbbbbb", "cccccc", "dddddd"];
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
	Object.assign(process.env, { PI_CODING_AGENT_DIR: repo, PI_BACKLOG_DIR: store.dir });
	delete process.env.BAKERY_ID;
	writeFileSync(join(repo, "bakery.json"), JSON.stringify({ repositories: { [repo]: { delivery: "local" } } }));
	execFileSync("git", ["init", "-qb", "main"], { cwd: repo });
	execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "base"], { cwd: repo });
	await store.commit(new Map([parent, a, b, c].map(id => [id, formatItem({
		id, title: id, status: "open", repos: [repo], created: id, updated: id, body: "", assignedTo: "bakery",
		parent: id === parent ? undefined : parent,
	})])), []);
	await app.start();
	await until(() => live.size === 2);
	assert.deepEqual(live, new Set([a, b]));
	app.interrupt(a);
	await until(() => live.has(c));
	assert.deepEqual(live, new Set([b, c]));
	assert.match(app.view().errors.get(a)!, /Interrupted/);
	app.retry(a);
	app.interrupt(c);
	await until(() => live.has(a));
	assert.deepEqual(starts.slice(2), [c, a]);
	assert.deepEqual([...app.view().errors.keys()], [c]);
	await mutateTask(store, a, item => { item.parent = b; });
	await until(() => app.view().errors.has(a));
	assert.match(app.view().errors.get(a)!, /Active ancestor/);
	assert.deepEqual(live, new Set([b]));
} finally {
	await app.quit();
	rmSync(repo, { recursive: true, force: true });
}
assert.equal(live.size, 0);
assert.equal(app.view().active.length, 0);
