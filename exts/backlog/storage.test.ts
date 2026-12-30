import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { meta, open, schema, setMeta, write } from "./db.ts";
import { decode, encode } from "./delta.ts";
import type { HistoryRecord, StoredRecord } from "./history.ts";
import { formatItem, revisionOf, timestamp } from "./item.ts";
import { exportLog } from "./log.ts";
import { change } from "./persistence.ts";

test("ambiguous heads and edits without byte savings stay snapshots", () => {
	const base = "a".repeat(256);
	const first: HistoryRecord = { version: 1, writer: "local", id: "first", seq: 1, requires: [],
		changes: { aaaaaa: { bases: [], before: null, content: base } } };
	for (const [bases, content] of [[[first.id, "other"], base + "!"], [[first.id], "b".repeat(256)]] as const) {
		const next: HistoryRecord = { ...first, id: "next", seq: 2,
			changes: { aaaaaa: { bases: [...bases], before: revisionOf(base), content } } };
		assert.equal(encode(next, new Map([["aaaaaa", { heads: [...bases], content: base }]]), () => first), next);
	}
});

test("delta budgets include literals and repeated copies, but exclude snapshots", () => {
	const limit = 16 * 1024 * 1024;
	const header = formatItem({ id: "aaaaaa", title: "Test", status: "open", repos: ["~/repo"], body: "",
		created: "then", updated: "now" }) + "\n";
	const base = header.padEnd(limit / 2, "x");
	const content = base + base.slice(header.length) + "y".repeat(header.length);
	const ids = ["aaaaaa", "bbbbbb", "cccccc", "dddddd", "eeeeee", "ffffff"];
	const first: HistoryRecord = { version: 1, writer: "local", id: "first", seq: 1, requires: [], changes: {} };
	const next: HistoryRecord = { ...first, id: "next", seq: 2, changes: {} };
	const before = revisionOf(base);
	for (const [i, id] of ids.entries()) {
		first.changes[id] = { bases: [], before: null, content: base };
		next.changes[id] = { bases: [first.id], before, content: i === 0 ? content + "!" : content };
	}
	const stored = encode(next, new Map(ids.map(id => [id, { heads: [first.id], content: base }])), () => first);
	assert.equal(stored.version, 2);
	assert.deepEqual(Object.values(stored.changes).map(change => "delta" in change), [false, true, true, true, true, false]);
	const earlier = new Map([[first.id, first]]);
	assert.deepEqual(decode(stored, earlier), next);
	const extra = { bases: [first.id], before, after: revisionOf(header), delta: [header] };
	stored.changes.ffffff = extra;
	assert.throws(() => decode(stored, earlier), /transaction limit/);
	stored.changes.aaaaaa = { ...extra, delta: [[0, base.length], [0, base.length], "!"] };
	assert.throws(() => decode(stored, earlier), /item limit/);
});

test("history and journal growth for 256-byte Bakery appends", async t => {
	const dir = mkdtempSync(join(tmpdir(), "backlog-growth-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const db = open(dir);
	t.after(() => db.close());
	await schema(dir, db);
	const writer = meta(db, "writer")!;
	const sessions = ["seed"];
	const earlier = new Map<string, HistoryRecord>();
	let snapshots = 0, bodies = 0, journal = 0;
	await write(db, () => {
		setMeta(db, "hostname", "synthetic");
		const last = db.prepare("SELECT body FROM history WHERE writer=? AND seq=?");
		for (let i = 0; i <= 512; i++) {
			// The comma and two escaped quotes add five bytes.
			if (i) sessions.push("s" + createHash("shake256", { outputLength: 125 }).update(String(i)).digest("hex"));
			const content = formatItem({ id: "aaaaaa", title: "Build", status: "open", repos: ["~/repo"], body: "",
				created: timestamp(new Date(0)), updated: timestamp(new Date(i * 1000)), bakery: { sessions } });
			change(db, { aaaaaa: content });
			const stored: StoredRecord = JSON.parse(String(last.get(writer, i + 1)!.body));
			assert.equal(stored.version, i ? 2 : 1);
			const full = decode(stored, earlier);
			assert.equal(full.changes.aaaaaa.content, content);
			earlier.set(full.id, full);
			snapshots += Buffer.byteLength(JSON.stringify(full));
			if (i !== 256 && i !== 512) continue;
			exportLog(dir, writer, db);
			const bytes = readFileSync(join(dir, "sync", writer, "000001.jsonl"));
			const history = Number(db.prepare("SELECT sum(length(CAST(body AS BLOB))) AS bytes FROM history").get()!.bytes);
			const header = bytes.indexOf(10) + 1;
			assert.equal(bytes.length, history + header + i + 1);
			const v1 = snapshots + header + i + 1;
			t.diagnostic(`${i}: history ${history}/${snapshots}, journal ${bytes.length}/${v1} bytes (actual/v1)`);
			if (i === 512) {
				assert.ok(history <= bodies * 2.3 && bytes.length <= journal * 2.3);
				assert.ok(history <= snapshots / 10 && bytes.length <= v1 / 10);
			}
			bodies = history;
			journal = bytes.length;
		}
	});
});
