import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { meta, open, schema, write } from "./db.ts";
import { exportLog } from "./log.ts";
import { addCharges, remember, transaction } from "./persistence.ts";
import { BacklogStore } from "./store.ts";

const charge = { item: "aaaaaa", entry: "entry", session: "session", cost: 1 };

test("retry completes a partial append or acknowledges an already durable one", async t => {
	const dir = mkdtempSync(join(tmpdir(), "backlog-log-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const store = new BacklogStore(dir);
	await store.sync();
	const db = open(dir);
	try {
		const writer = meta(db, "writer")!;
		const path = join(dir, "sync", writer, "000001.jsonl");
		for (const entry of ["partial", "unacknowledged"]) {
			await write(db, () => remember(db, { ...transaction(db), charges: addCharges(db, [{ ...charge, entry }]) }, true));
			await assert.rejects(write(db, () => {
				exportLog(dir, writer, db);
				throw new Error("lost acknowledgement");
			}), /lost acknowledgement/);
			const complete = readFileSync(path);
			if (entry === "partial") {
				truncateSync(path, complete.length - 5);
				db.exec("PRAGMA user_version=1");
				const peer = open(dir);
				try {
					await Promise.all([schema(dir, db), schema(dir, peer)]);
					assert.equal(peer.prepare("PRAGMA user_version").get()!.user_version, 2);
				} finally { peer.close(); }
			}
			assert.deepEqual((await store.sync()).warnings, []);
			assert.deepEqual(readFileSync(path), complete);
		}
		assert.equal((await store.readCosts()).get(charge.item), 2);
	} finally { db.close(); }
});

test("a batch rotates at 10 MiB and retries across a lost acknowledgement and partial header", async t => {
	const dir = mkdtempSync(join(tmpdir(), "backlog-log-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const store = new BacklogStore(dir);
	await store.recordCharges([charge]);
	const db = open(dir);
	t.after(() => db.close());
	const writer = meta(db, "writer")!;
	const first = join(dir, "sync", writer, "000001.jsonl"), second = join(dir, "sync", writer, "000002.jsonl");
	const limit = 10 * 1024 * 1024;
	await write(db, () => {
		const filler = { ...charge, entry: "é" };
		const record = { ...transaction(db), charges: [filler] };
		filler.entry += "x".repeat(limit - readFileSync(first).length - Buffer.byteLength(JSON.stringify(record)) - 1);
		remember(db, record, true);
		remember(db, { ...transaction(db), charges: [{ ...charge, entry: "next" }] }, true);
	});
	await assert.rejects(write(db, () => {
		exportLog(dir, writer, db);
		throw new Error("lost acknowledgement");
	}), /lost acknowledgement/);
	const closed = readFileSync(first), complete = readFileSync(second);
	assert.equal(closed.length, limit);
	assert.equal(JSON.parse(complete.toString().split("\n")[1]).seq, 3);
	truncateSync(second, 5);
	assert.deepEqual((await store.sync()).warnings, []);
	assert.deepEqual(readFileSync(second), complete);
	await store.recordCharges([{ ...charge, entry: "later" }]);
	assert.deepEqual(readFileSync(first), closed);
	assert.equal(JSON.parse(readFileSync(second, "utf8").split("\n")[2]).seq, 4);
});

test("a gap, unknown version or replacement cannot silently advance a remote cursor", async t => {
	const root = mkdtempSync(join(tmpdir(), "backlog-transfer-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const from = new BacklogStore(join(root, "a")), to = new BacklogStore(join(root, "b"));
	await from.recordCharges([charge]);
	const writer = readFileSync(join(from.dir, "local", "identity"), "utf8");
	const file = join("sync", writer, "000001.jsonl");
	const target = join(to.dir, file);
	cpSync(join(from.dir, file), target);
	await to.sync();
	const original = readFileSync(target, "utf8");
	await from.recordCharges([{ ...charge, entry: "second" }]);
	const complete = readFileSync(join(from.dir, file), "utf8");
	const last = JSON.parse(complete.slice(original.length));
	writeFileSync(target, original + JSON.stringify({ ...last, seq: 3 }) + "\n");
	assert.match((await to.sync()).warnings.join(), /sequence/);
	writeFileSync(target, original + JSON.stringify({ ...last, version: 3 }) + "\n");
	await assert.rejects(to.sync(), /upgrade/);
	writeFileSync(target, complete.replace('"cost":1', '"cost":9'));
	await assert.rejects(to.sync(), /changed/);
	assert.equal((await to.readCosts()).get(charge.item), 1);
	writeFileSync(target, complete);
	assert.deepEqual((await to.sync()).warnings, []);
	assert.equal((await to.readCosts()).get(charge.item), 2);
});
