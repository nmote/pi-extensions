import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordCosts } from "../exts/backlog/costs.ts";
import { runBacklogOperations } from "../exts/backlog/operations.ts";
import { BacklogStore, formatItem } from "../exts/backlog/store.ts";
import { acknowledge, mutateTask } from "../exts/backlog/task.ts";
import { freshRecipients, sendMessage } from "../exts/backlog/threads.ts";
import { parseHeader } from "./protocol.ts";
import { Bakery } from "./app.ts";
import type { LaunchOptions } from "./worker.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "bakery-slots-")));
const repo = join(home, "capped"), other = join(home, "other");
const store = new BacklogStore(join(home, "backlog"));
const [parent, a1, a2, b1, b2] = ["aaaaaa", "bbbbbb", "cccccc", "dddddd", "eeeeee"];
const live = new Set<string>();
const starts: string[] = [];
const steered: { id: string; text: string }[] = [];
const pauses: string[] = [];
const settle = new Map<string, () => void>();
const workers = new Map<string, LaunchOptions>();
async function receive(id: string, text = workers.get(id)!.prompt) {
	const header = parseHeader(id, text)!;
	await mutateTask(store, id, (item, snapshot) => acknowledge(item, snapshot, header.receipt, header.kind === "steer" ? "steer" : "full"));
	workers.get(id)!.onEvent({ type: "message_end", message: { role: "user", content: text } });
}
const app = new Bakery(store, opts => {
	const { id } = opts;
	workers.set(id, opts);
	starts.push(id);
	live.add(id);
	let stop!: () => void;
	return {
		done: new Promise<"interrupted" | "paused">(resolve => {
			stop = () => resolve("interrupted");
			settle.set(id, () => { live.delete(id); resolve("paused"); });
		}),
		async interrupt() { live.delete(id); stop(); },
		async pause(explicit) {
			if (explicit) pauses.push(id);
		},
		async steer(text) { steered.push({ id, text }); },
	};
});

async function until(ready: () => boolean, scheduler = app) {
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(JSON.stringify([starts, ...scheduler.view().errors]))), 15_000);
		const check = () => {
			if (!ready()) return;
			clearTimeout(timer);
			unsubscribe();
			resolve();
		};
		const unsubscribe = scheduler.subscribe(check);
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
	app.toggleGlobalPause();
	await app.start();
	await until(() => app.view().snapshot.items.has(a1));
	assert.deepEqual(app.view().active, []);
	app.toggleGlobalPause();
	await until(() => live.size === 2);
	assert.deepEqual(live, new Set([a1, b1]));
	assert.equal(app.view().active.length, 2, "global limit holds back b2");
	await recordCosts(store, "interactive", [{ entry: "usage", item: a1, cost: 1.25 }]);
	await until(() => app.view().costs.get(a1) === 1.25);
	assert.equal(steered.length, 0, "cost refresh does not steer workers");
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
	const revise = (title: string) => runBacklogOperations(store, [{ action: "update", id: b2, title }], { cwd: repo });
	const descriptions = () => steered.filter(s => s.id === b2 && s.text.includes("external edits"));
	await revise("Revision A");
	await until(() => app.view().snapshot.items.get(b2)?.item.title === "Revision A");
	assert.equal(descriptions().length, 0, "wait for the startup snapshot before steering");
	await receive(b2);
	await until(() => descriptions().length > 0);
	await revise("Revision B");
	await until(() => app.view().snapshot.items.get(b2)?.item.title === "Revision B");
	await revise("Revision A");
	await until(() => app.view().snapshot.items.get(b2)?.item.title === "Revision A");
	assert.equal(descriptions().length, 1, "don't leave stale B queued after a reversion");
	await receive(b2, descriptions()[0].text);
	const question = await mutateTask(store, b2, (_, snapshot) => sendMessage(snapshot, b2, parent, "Which branch?", undefined, true));
	await until(() => freshRecipients(app.view().snapshot).has(parent));
	await mutateTask(store, b2, (_, snapshot) => {
		let thread: string | undefined;
		for (const text of ["Notice A", "Notice B", "Notice C", "Notice D"]) {
			thread = sendMessage(snapshot, "session:operator", b2, text, thread).id;
		}
	});
	const notices = () => steered.filter(s => s.id === b2 && s.text.includes("Notice "));
	await until(() => notices().length >= 3);
	await runBacklogOperations(store, [{ action: "update", id: b2, dependsOn: [b1] }], { cwd: repo });
	await until(() => steered.some(s => s.id === b2 && s.text.includes("independent work only")));
	assert.equal(notices().length, 3, "control changes bypass a full steering window");
	assert.deepEqual(live, new Set([a1, b2]), "interactive steering reaches a running child without preemption");
	await receive(b2, notices()[0].text);
	await until(() => notices().length >= 4);
	for (const notice of notices().slice(1)) await receive(b2, notice.text);
	assert.deepEqual(notices().map(s => s.text.match(/Notice ./g)), [["Notice A"], ["Notice B"], ["Notice C"], ["Notice D"]]);
	await runBacklogOperations(store, [{ action: "update", id: b2, dependsOn: [] }], { cwd: repo });
	app.interrupt(a1);
	await until(() => live.has(parent));
	assert(live.has(b2), "an unread message outranks b1 while the requester runs");
	await receive(parent);
	await mutateTask(store, b2, (_, snapshot) => sendMessage(snapshot, parent, b2, "main", question.id));
	await until(() => steered.some(s => s.id === b2 && s.text.includes("main")));
	await mutateTask(store, b2, (_, snapshot) => sendMessage(snapshot, b2, parent, "Which remote?", question.id, true));
	const followUp = () => steered.find(s => s.id === parent && s.text.includes("Which remote?"));
	await until(() => !!followUp());
	await receive(parent, followUp()!.text);
	assert.equal(starts.filter(id => id === parent).length, 1, "the running supervisor receives the follow-up in place");
	await mutateTask(store, b2, (_, snapshot) => sendMessage(snapshot, parent, b2, "origin", question.id));
	app.interrupt(b2);
	await until(() => live.has(b1));
	assert.deepEqual(live, new Set([parent, b1]), "a descendant starts under a running supervisor");
	app.retry(b2);
	app.interrupt(parent);
	await until(() => live.has(b2));
	assert.deepEqual(live, new Set([b1, b2]));
	app.toggleGlobalPause();
	assert.deepEqual(new Set(pauses), live);
	settle.get(b1)!();
	await until(() => app.view().active.length === 1);
	app.toggleGlobalPause();
	await until(() => live.has(b1));
	assert.equal(starts.filter(id => id === b2).length, 2, "resume keeps winding-down jobs reserved");
	assert(app.view().errors.has(a2));
	pauses.length = 0;
	const status = (await store.load()).items.get(parent)!.item.status;
	await app.setPaused(parent, true);
	assert.deepEqual(pauses, [b1], "the individual pause only needs to wind down the restarted worker");
	assert.equal((await store.load()).items.get(parent)!.item.status, status);
	await app.quit(); // Interrupt during wind-down.
	const added = "ffffff";
	const root = (await store.load()).items.get(parent)!.item;
	await store.commit(new Map([[added, formatItem({ ...root, id: added, parent, bakery: undefined })]]), []);
	const restart = new Bakery(store, () => { throw new Error("unexpected worker"); });
	try {
		await restart.start();
		await until(() => restart.view().snapshot.items.has(added), restart);
		assert.deepEqual(restart.view().active, [], "no restart to finish winding down, including new children");
		restart.toggleGlobalPause();
		await restart.setPaused(parent, false);
		assert(!freshRecipients(restart.view().snapshot).has(parent));
		await mutateTask(store, added, (_, snapshot) => sendMessage(snapshot, added, parent, "New checkpoint pending"));
		await until(() => freshRecipients(restart.view().snapshot).has(parent), restart);
		assert.deepEqual(restart.view().active, [], "global pause blocks supervisor replies");
		restart.toggleGlobalPause();
		await until(() => restart.view().active.length > 0, restart);
		assert.equal(restart.view().active[0].id, parent);
		restart.toggleGlobalPause();
		await until(() => !restart.view().active.length, restart);
		assert.equal((await store.load()).items.get(parent)!.item.bakery?.pausedAt, undefined);
	} finally { await restart.quit(); }
	assert.deepEqual([...restart.view().errors], [], "pause during provisioning prevents launch");
} finally {
	await app.quit();
	rmSync(home, { recursive: true, force: true });
}
assert.equal(live.size, 0);
assert.equal(app.view().active.length, 0);
