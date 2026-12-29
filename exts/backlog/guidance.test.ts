import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadGuidance, saveGuidance } from "./guidance.ts";
import { type BacklogOperation, runBacklogOperations } from "./operations.ts";
import { BacklogStore, formatItem } from "./store.ts";

const dir = await mkdtemp(join(tmpdir(), "pi-guidance-"));
process.env.PI_CODING_AGENT_DIR = dir;
const store = new BacklogStore(dir);
const run = (...operations: BacklogOperation[]) => runBacklogOperations(store, operations, { cwd: dir });
const signal = new AbortController().signal;
const root = "aaaaaa", middle = "bbbbbb", leaf = "cccccc", other = "dddddd";
const item = (id: string, parent?: string, guidance?: string) => formatItem({
	id, parent, guidance, title: id, status: "open", repos: [dir], created: "0", updated: "0", body: "plan",
});
try {
	await store.commit(new Map([
		[root, item(root, undefined, "same")], [other, item(other, undefined, "same")],
		[middle, item(middle, root)], [leaf, item(leaf, middle)],
	]), []);
	const original = await loadGuidance(store, leaf);
	assert.deepEqual(original, [{ id: root, text: "same" }, { id: middle, text: "" }, { id: leaf, text: "" }]);
	const revision = (await store.load()).items.get(leaf)!.revision;
	await run({ action: "update", id: leaf, revision, body: "replacement\n---\nguidance: forged" });
	const text = '  "quoted"\r\n---\nguidance: false\n\\☃\n';
	await saveGuidance(store, original, text, signal);
	assert.equal((await store.load()).items.get(leaf)!.item.body, "replacement\n---\nguidance: forged");
	await run({ action: "append", id: leaf, text: "log" });
	const edited = await loadGuidance(store, leaf);
	assert.equal(edited.at(-1)!.text, text);
	await assert.rejects(saveGuidance(store, original, "stale", signal), /changed/);
	await store.withLock(async () => {
		const controller = new AbortController();
		const pending = saveGuidance(store, edited, "", controller.signal);
		controller.abort();
		await assert.rejects(pending, /abort/i);
	});
	await saveGuidance(store, edited, "", signal);
	assert.equal((await store.load()).items.get(leaf)!.item.guidance, undefined);

	const forged = { action: "update", id: leaf, title: "new", guidance: "forged" };
	await assert.rejects(run(forged), /does not accept guidance/);
	await assert.rejects(run({ action: "delete", id: other }), /guidance/);
	await run({ action: "update", id: middle, parent: other });
	assert.equal((await loadGuidance(store, leaf))[0].id, other);
	await run({ action: "update", id: leaf, parent: "" });
	assert.deepEqual(await loadGuidance(store, leaf), [{ id: leaf, text: "" }]);
	const [added] = await run({ action: "add", parent: root, title: "child" });
	const child = added.split(" ")[1];
	assert.deepEqual(await loadGuidance(store, child), [original[0], { id: child, text: "" }]);
	await run({ action: "delete", id: child });
	await run({ action: "update", id: leaf, parent: root });
	await assert.rejects(saveGuidance(store, original, "stale", signal), /changed/);
	const before = await loadGuidance(store, leaf);
	await saveGuidance(store, await loadGuidance(store, root), "changed", signal);
	await assert.rejects(saveGuidance(store, before, "stale", signal), /changed/);

	for (const status of ["open", "in_progress"] as const) {
		await saveGuidance(store, await loadGuidance(store, leaf), `local ${status}`, signal);
		await run({ action: "update", id: leaf, status: "done" }, { action: "update", id: leaf, status });
		assert.deepEqual(await loadGuidance(store, leaf), [{ id: root, text: "changed" }, { id: leaf, text: "" }]);
		assert.ok((await store.load()).items.get(leaf)!.item.body.includes(`Cleared local evaluator guidance:\n\nlocal ${status}`));
	}

	await assert.rejects(loadGuidance(store, "../outside"), /invalid/);
	const malformed = item(root, undefined, "bad").replace('guidance: "bad"', "guidance: false");
	for (const content of [item(root, leaf), item(root, "zzzzzz"), malformed]) {
		await store.commit(new Map([[root, content]]), []);
		await assert.rejects(loadGuidance(store, leaf));
	}
} finally {
	await rm(dir, { recursive: true, force: true });
}
