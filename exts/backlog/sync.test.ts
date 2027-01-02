import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { meta, open } from "./db.ts";
import type { Conflict } from "./history.ts";
import { loadGuidance } from "./guidance.ts";
import { runBacklogOperations } from "./operations.ts";
import { recordPullRequests } from "./pull-requests.ts";
import { BacklogStore, formatItem, revisionOf, type BacklogItem } from "./store.ts";

const x = "aaaaaa", y = "bbbbbb", z = "cccccc";
const at = "2026-01-01T00:00:00Z";
const charge = { session: "session", entry: "entry", item: x, cost: 0.25 };

function item(id: string, title = id, extra: Partial<BacklogItem> = {}): BacklogItem {
	return { id, title, body: "", status: "open", repos: ["~/project"], created: at, updated: at, ...extra };
}

function machine(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "backlog-sync-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return new BacklogStore(dir);
}

function put(store: BacklogStore, ...items: BacklogItem[]) {
	return store.commit(new Map(items.map(i => [i.id, formatItem(i)])), []);
}

function copy(from: BacklogStore, to: BacklogStore) {
	cpSync(join(from.dir, "sync"), join(to.dir, "sync"), {
		recursive: true,
		filter: (src, dest) => !src.endsWith(".jsonl") || !existsSync(dest) || statSync(src).size > statSync(dest).size,
	});
}

function segment(store: BacklogStore, on = store) {
	const id = readFileSync(join(store.dir, "local", "identity"), "utf8").trim();
	return join(on.dir, "sync", id, "000001.jsonl");
}

async function clean(store: BacklogStore) {
	assert.deepEqual(await store.sync(), { warnings: [], conflicts: [] });
}

async function state(store: BacklogStore) {
	return { items: (await store.load()).items, costs: await store.readCosts() };
}

async function migration(t: TestContext) {
	const a = machine(t), b = machine(t);
	const parent = item(x, "Release", { guidance: "Ask before publishing.", createdInSession: "planning" });
	const child = item(y, "Build", {
		parent: x, dependsOn: [z], assignedTo: "bakery", body: "Build both platforms.",
		bakery: {
			sessions: ["build"], branch: "build", base: "main",
			threads: [{ id: "question", kind: "guidance_change", messages: [
				{ author: y, action: "ask", at, text: "May I publish?" },
				{ author: "human", action: "answer", at, text: "No." },
			] }],
		},
	});
	const original = formatItem(parent).replace("status: open", "status: approved");
	const files = new Map([[`${x}.md`, original], [`${y}.md`, formatItem(child)], [`${z}.md`, formatItem(item(z))]]);
	for (const [name, data] of files) writeFileSync(join(a.dir, name), data);
	const costs = new DatabaseSync(join(a.dir, "costs.sqlite"));
	try {
		costs.exec(`CREATE TABLE charges(session TEXT, entry TEXT, item TEXT NOT NULL, cost REAL NOT NULL,
			PRIMARY KEY(session,entry)) WITHOUT ROWID`);
		costs.prepare("INSERT INTO charges VALUES (?,?,?,?)").run(charge.session, charge.entry, x, charge.cost);
	} finally {
		costs.close();
	}
	writeFileSync(join(a.dir, `${z}.md`), "broken");
	await assert.rejects(a.sync(), /cccccc/);
	assert.equal(readFileSync(join(a.dir, `${x}.md`), "utf8"), original);
	assert.ok(existsSync(join(a.dir, "costs.sqlite")));
	writeFileSync(join(a.dir, `${z}.md`), files.get(`${z}.md`)!);

	// A collision interrupts archival after the first move.
	const archive = join(a.dir, "local", "legacy");
	mkdirSync(archive);
	const obstacle = join(archive, `${y}.md`);
	writeFileSync(obstacle, "occupied");
	await assert.rejects(a.sync(), /legacy/i);
	const baseline = readFileSync(segment(a), "utf8");
	assert.equal(readFileSync(join(archive, `${x}.md`), "utf8"), original);
	assert.equal(readFileSync(join(a.dir, `${y}.md`), "utf8"), formatItem(child));
	rmSync(obstacle);
	writeFileSync(segment(a), baseline.slice(0, -1));
	await assert.rejects(a.sync(), /baseline verification/);
	assert.ok(existsSync(join(a.dir, `${y}.md`)));
	writeFileSync(segment(a), baseline);
	const restarted = new BacklogStore(a.dir);
	await clean(restarted);
	assert.equal(readFileSync(segment(a), "utf8"), baseline);
	for (const [name, data] of files) {
		assert.equal(readFileSync(join(archive, name), "utf8"), data);
		assert.ok(!existsSync(join(a.dir, name)));
	}
	assert.ok(existsSync(join(archive, "costs.sqlite")));
	const expected = await state(restarted);
	assert.deepEqual(expected.items.get(x), { item: parent, revision: revisionOf(original) });
	assert.deepEqual(expected.items.get(y)?.item, child);
	assert.deepEqual(expected.costs, new Map([[x, charge.cost]]));

	const stale = formatItem(item(x, "Old copy"));
	writeFileSync(join(b.dir, `${x}.md`), stale);
	copy(a, b);
	const incoming = segment(a, b);
	writeFileSync(incoming, baseline.slice(0, baseline.indexOf("\n") + 1));
	await assert.rejects(b.sync(), /header without records/);
	writeFileSync(incoming, baseline.slice(0, -10));
	await assert.rejects(b.sync(), /incomplete|partial/i);
	assert.equal(readFileSync(join(b.dir, `${x}.md`), "utf8"), stale);
	assert.equal(readFileSync(incoming, "utf8"), baseline.slice(0, -10));
	copy(a, b);
	await clean(b);
	assert.deepEqual(await state(b), expected);
	assert.equal(readFileSync(join(b.dir, "local", "legacy", `${x}.md`), "utf8"), stale);

	// A complete later writer's log alone cannot authorize another migration.
	const c = machine(t);
	await put(b, item(z, "After cutover"));
	writeFileSync(join(c.dir, `${x}.md`), stale);
	cpSync(segment(b), segment(b, c));
	await assert.rejects(c.sync(), /baseline/i);
	assert.equal(readFileSync(join(c.dir, `${x}.md`), "utf8"), stale);
	copy(b, c);
	await clean(c);
	assert.deepEqual(await state(c), await state(b));
}

async function legacyDepth(t: TestContext) {
	const a = machine(t), b = machine(t);
	const ids = [x, y, z, "dddddd", "eeeeee", "ffffff"];
	for (const [index, id] of ids.entries()) {
		writeFileSync(join(a.dir, `${id}.md`), formatItem(item(id, id, { parent: ids[index - 1] })));
	}
	await clean(a);
	await put(a, item("ffffff", "Edited", { parent: "eeeeee" }), item("gggggg"));
	copy(a, b);
	await clean(b);
	assert.deepEqual(await state(b), await state(a));
	await assert.rejects(put(b, item("hhhhhh", "New", { parent: "eeeeee" })),
		/exceeds 5 levels.*hhhhhh -> eeeeee -> dddddd -> cccccc -> bbbbbb -> aaaaaa/);
	await put(b, item("ffffff"));
	await assert.rejects(put(b, item("ffffff", "Restored", { parent: "eeeeee" })), /exceeds 5 levels/);
}

async function exchange(t: TestContext) {
	const a = machine(t), b = machine(t), c = machine(t);
	await put(a, item(x), item(y));
	copy(a, b);
	await clean(b);
	await put(a, item(x, "One"));
	await put(b, item(y, "Two"));
	await a.recordCharges([charge]);
	await b.recordCharges([charge, { ...charge, session: "other" }]);
	copy(b, a);
	await clean(a);
	assert.equal((await a.load()).items.get(y)?.item.title, "Two");
	await put(a, item(z, "Child", { parent: y }));
	copy(a, b);
	await clean(b);
	assert.equal((await b.load()).items.get(x)?.item.title, "One");
	copy(a, c);
	await clean(c);
	await put(b, item(z, "Independent"));
	copy(b, a);
	await clean(a);
	await a.commit(new Map(), [y]);
	// Deliver the deletion without the other writer's edge removal.
	cpSync(segment(a), segment(a, c));
	assert.match((await c.sync()).warnings.join(" "), /missing/i);
	assert.ok((await c.load()).items.has(y));
	const expected = await state(a);
	assert.deepEqual([...expected.items.keys()].sort(), [x, z]);
	assert.deepEqual(expected.costs, new Map([[x, 0.5]]));
	await assert.rejects(a.recordCharges([{ ...charge, entry: "extra" }, { ...charge, cost: 1 }]), /conflicting charge/i);
	assert.deepEqual(await a.readCosts(), expected.costs);
	for (const peer of [b, c, b]) {
		copy(a, peer);
		await clean(peer);
		assert.deepEqual(await state(peer), expected);
	}

	const log = segment(a);
	for (const suffix of ["", "-wal", "-shm"]) rmSync(join(a.dir, "local", `backlog.sqlite${suffix}`), { force: true });
	const rebuilt = new BacklogStore(a.dir);
	await clean(rebuilt);
	assert.deepEqual(await state(rebuilt), expected);
	await put(rebuilt, item(x, "After rebuild"));
	assert.equal(segment(rebuilt), log);
	copy(rebuilt, b);
	await clean(b);
	assert.equal((await b.load()).items.get(x)?.item.title, "After rebuild");
}

function records(store: BacklogStore) {
	return readFileSync(segment(store), "utf8").trimEnd().split("\n").slice(1).map(line => JSON.parse(line));
}

async function compact(t: TestContext) {
	const a = machine(t), b = machine(t), fresh = machine(t);
	const text = (title: string, middle: string, parent?: string) => item(x, title, {
		body: "🪴e\u0301".repeat(80) + middle + "漢字\r\n".repeat(100) + title, parent,
	});
	await put(a, text("base", "first"), item(y));
	copy(a, b);
	await clean(b);
	const edited = text("edited", "🌏", y);
	await put(a, edited, item(z));
	const mixed = records(a)[1];
	assert.equal(mixed.version, 2);
	assert.ok(mixed.changes[x].delta.filter(Array.isArray).length >= 2);
	assert.equal(mixed.changes[z].content, formatItem(item(z)));
	copy(a, b);
	await clean(b);
	assert.equal((await b.load()).items.get(x)!.revision, revisionOf(formatItem(edited)));
	await put(a, text("left", "left"));
	await put(b, text("right", "right"));
	assert.equal(records(b)[0].version, 1); // cross-writer base
	await put(b, text("final", "right"));
	assert.equal(records(b)[1].version, 2);
	copy(b, a);
	const dispute = await conflict(a);
	const winner = formatItem(text("final", "right"));
	await a.resolve(dispute, dispute.options.find(o => o.values[x].content === winner)!);
	assert.equal(records(a).at(-1).version, 1);
	await a.commit(new Map(), [y]); // prerequisite traversal through the selected delta
	assert.ok(records(a).at(-1).requires.includes(records(b)[0].id));
	copy(a, fresh);
	await clean(fresh);
	assert.deepEqual(await state(fresh), await state(a));
	assert.equal((await fresh.load()).items.get(x)!.revision, revisionOf(winner));
}

async function rotated(t: TestContext) {
	const a = machine(t), b = machine(t), fresh = machine(t);
	const edit = (title: string) => item(x, title, { body: "sample".repeat(100) });
	for (const title of ["base", "middle", "final"]) await put(a, edit(title));
	const [header, base, middle, final] = readFileSync(segment(a), "utf8").trimEnd().split("\n");
	assert.equal(JSON.parse(final).version, 2);
	await clean(b);
	const first = segment(a, b), second = first.replace("000001.jsonl", "000002.jsonl");
	const third = first.replace("000001.jsonl", "000003.jsonl");
	cpSync(segment(a), first);
	writeFileSync(first, `${header}\n${base}\n`);
	writeFileSync(third, `${header}\n${final}\n`);
	assert.match((await b.sync()).warnings.join(), /000002.*missing/);
	for (const tail of ["", middle.slice(0, -1)]) {
		writeFileSync(second, `${header}\n${tail}`);
		assert.match((await b.sync()).warnings.join(), /header without records|incomplete line/);
		assert.equal((await b.load()).items.get(x)?.item.title, "base");
	}
	writeFileSync(second, `${header}\n${middle}\n`);
	await clean(b);
	assert.deepEqual(await state(b), await state(a));
	copy(b, fresh);
	await clean(fresh);
	assert.deepEqual(await state(fresh), await state(a));
	rmSync(third);
	assert.match((await b.sync()).warnings.join(), /000003.*missing/);
	writeFileSync(first, `${middle}\n`, { flag: "a" });
	await assert.rejects(b.sync(), /closed log changed/);
}

async function corruption(t: TestContext) {
	const a = machine(t), b = machine(t);
	await clean(b);
	const large = (title: string) => item(x, title, { body: "x".repeat(400) });
	await put(a, large("first"));
	await put(a, large("second"));
	await put(a, large("third"));
	copy(a, b);
	const file = segment(a, b);
	const original = readFileSync(file, "utf8");
	const [header, first, second, third] = original.trimEnd().split("\n").map(line => JSON.parse(line));
	const db = open(b.dir);
	t.after(() => db.close());
	second.requires.push(randomUUID());
	const valid = third.changes[x];
	const corrupt = [
		{ ...third, version: 1 }, { ...third, changes: {} }, { ...third, resolution: { reviewed: [], accepted: [] } },
		...[{ content: null }, { bases: [] }, { bases: [first.id, second.id] }, { bases: [third.id] },
			{ bases: [first.id] }, { before: "000000000000" }, { after: "000000000000" },
			{ delta: ["broken"], after: revisionOf("broken") },
			...[null, {}, [0], [0, 1, 2], [-1, 1], [0, 0], [0, 1.5], [0, 2 ** 53], [500, 500]].map(op => ({ delta: [op] })),
		].map(patch => ({ ...third, changes: { [x]: { ...valid, ...patch } } })),
	];
	for (const record of corrupt) {
		writeFileSync(file, [header, first, second, record].map(row => JSON.stringify(row) + "\n").join(""));
		await assert.rejects(b.sync(), /delta|snapshot|title/i);
		assert.equal(meta(db, `cursor:${first.writer}`), undefined);
		assert.equal(db.prepare("SELECT 1 FROM history").get(), undefined);
	}
	writeFileSync(file, original);
	await clean(b);
	assert.deepEqual(await state(b), await state(a));
}

async function exportRetry(t: TestContext) {
	const a = machine(t), b = machine(t);
	const body = "body".repeat(100);
	await put(a, item(x, "Initial", { body }));
	const sync = join(a.dir, "sync");
	renameSync(sync, `${sync}.offline`);
	writeFileSync(sync, "unavailable");
	const warnings: string[] = [];
	a.onWarning = message => warnings.push(message);
	await put(a, item(x, "Committed", { body }));
	assert.match(warnings.join(" "), /export/i);
	assert.equal((await a.load()).items.get(x)?.item.title, "Committed");
	rmSync(sync);
	renameSync(`${sync}.offline`, sync);
	const db = open(a.dir);
	const pending = String(db.prepare("SELECT body FROM history WHERE pending=1").get()!.body);
	db.close();
	assert.equal(JSON.parse(pending).version, 2);
	writeFileSync(segment(a), pending.slice(0, -10), { flag: "a" });
	await clean(new BacklogStore(a.dir));
	assert.ok(readFileSync(segment(a), "utf8").endsWith(pending + "\n"));
	copy(a, b);
	await clean(b);
	assert.deepEqual(await state(b), await state(a));
}

async function conflict(store: BacklogStore) {
	const { conflicts } = await store.sync();
	assert.equal(conflicts.length, 1);
	return conflicts[0];
}

function choice(conflict: Conflict, title: string) {
	const option = conflict.options.find(o => o.values[x].content === formatItem(item(x, title)));
	assert.ok(option);
	return option;
}

async function ownership(t: TestContext) {
	const a = machine(t), b = machine(t), fresh = machine(t);
	await put(a, item(x), item(y));
	copy(a, b);
	await clean(b);
	const owner = (id: string, repository: string) => item(id, id, {
		assignedTo: "bakery", status: "done",
		bakery: { pullRequests: [{ repository, number: 7, url: `https://github.com/${repository}/pull/7` }] },
	});
	await put(a, owner(x, "Org/Repo"));
	await assert.rejects(put(a, owner(y, "org/repo")), /conflicting ownership/);
	await put(b, owner(y, "org/repo"));
	copy(b, a);
	const dispute = await conflict(a);
	assert.deepEqual(dispute.ids, [x, y]);
	await a.resolve(dispute, dispute.options.find(option => option.values[x].content === formatItem(owner(x, "Org/Repo")))!);
	copy(a, fresh);
	await clean(fresh);
	const snapshot = await fresh.load();
	const refs = snapshot.items.get(x)!.item.bakery!.pullRequests!;
	assert.equal(refs[0].repository, "org/repo");
	assert.throws(() => recordPullRequests(snapshot.items.get(y)!.item, snapshot, refs), /already owned/);
}

async function conflicts(t: TestContext) {
	const a = machine(t), b = machine(t), c = machine(t), fresh = machine(t);
	await put(a, item(x), item(y), item(z));
	for (const peer of [b, c]) {
		copy(a, peer);
		await clean(peer);
	}
	await put(a, item(x, "A"));
	await put(b, item(x, "B"), item(y, "B"));
	await put(c, item(y, "C"));
	copy(b, a);
	const stale = await conflict(a);
	await assert.rejects(runBacklogOperations(a, [{ action: "append", id: y, text: "blocked" }], { cwd: a.dir }), /conflict/i);
	await put(a, item(z, "Unrelated"));
	copy(c, a);
	const current = await conflict(a);
	await assert.rejects(a.resolve(stale, choice(stale, "B")), /stale|changed/i);
	copy(a, fresh);
	const replayed = await conflict(fresh);
	assert.equal(replayed.options.length, 2);
	assert.equal(choice(replayed, "A").values[y].content, formatItem(item(y, "C")));
	assert.equal(choice(replayed, "B").values[y].content, formatItem(item(y, "B")));
	await a.resolve(current, choice(current, "A"));
	copy(a, b);
	await clean(b);
	assert.equal((await b.load()).items.get(y)?.item.title, "C");
	await put(b, item(x, "Follow-up"));
	copy(b, c);
	await clean(c);
	assert.equal((await c.load()).items.get(x)?.item.title, "Follow-up");

	await fresh.resolve(replayed, choice(replayed, "B"));
	copy(c, fresh);
	const decisions = await conflict(fresh);
	await fresh.resolve(decisions, choice(decisions, "B"));
	const rebuilt = machine(t);
	for (const peer of [a, b, c, rebuilt]) {
		copy(fresh, peer);
		await clean(peer);
		const { items } = await peer.load();
		assert.deepEqual([x, y, z].map(id => items.get(id)?.item.title), ["B", "B", "Unrelated"]);
	}
}

async function localChoice(t: TestContext) {
	const a = machine(t), b = machine(t), c = machine(t);
	await put(a, item(x), item(y, "Child", { parent: x }));
	copy(a, b);
	copy(a, c);
	await put(a, item(x, "A", { guidance: "First" }));
	await put(b, item(x, "B", { guidance: "Second" }));
	copy(a, b);
	copy(b, a);
	await put(c, item(z));
	for (const [store, title] of [[a, "A"], [b, "B"]] as const) {
		const local = (await conflict(store)).options[0];
		assert.match(local.values[x].content!, new RegExp(`title: "${title}"`));
		await assert.rejects(loadGuidance(store, y), /conflict/i);
		copy(c, store);
		assert.deepEqual((await conflict(store)).options[0], local);
	}
}

async function disputedEdge(t: TestContext) {
	const a = machine(t), b = machine(t);
	await put(a, item(x), item(y));
	copy(a, b);
	await put(a, item(y, "Independent"));
	await put(b, item(y, "Child", { parent: x }));
	copy(b, a);
	await conflict(a);
	assert.ok((await a.load()).blocked?.has(x));
	await assert.rejects(a.commit(new Map(), [x]), /conflict/);
}

async function claim(store: BacklogStore, name: string) {
	await store.recordCharges([charge, { ...charge, entry: name }]);
	try {
		await runBacklogOperations(store, [
			{ action: "update", id: y, title: name },
			{ action: "update", id: x, revision: revisionOf(formatItem(item(x))), assignedTo: name, status: "in_progress" },
		], { cwd: store.dir });
		return true;
	} catch (error) {
		assert.match(String(error), /changed since revision/);
		return false;
	}
}

async function writer(dir: string) {
	const store = new BacklogStore(dir);
	process.send!("ready");
	await once(process, "message");
	process.send!(await claim(store, "child"));
	await once(process, "message");
	await store.withLock(async locked => {
		await locked.commit(new Map([[x, formatItem(item(x, "Uncommitted"))]]), [y]);
		process.send!("staged");
		await once(process, "message");
	});
}

async function concurrency(t: TestContext) {
	const store = machine(t);
	for (const id of [x, y]) writeFileSync(join(store.dir, `${id}.md`), formatItem(item(id)));
	const child = fork(new URL(import.meta.url), ["writer", store.dir], { execArgv: ["--import", "tsx"] });
	const exit = once(child, "exit");
	const receive = () => Promise.race([
		once(child, "message", { signal: AbortSignal.timeout(20000) }).then(([message]) => message),
		exit.then(([code, signal]) => assert.fail(`writer exited: ${code ?? signal}`)),
	]);
	try {
		assert.equal(await receive(), "ready");
		child.send("claim");
		const [parentWon, childWon] = await Promise.all([claim(store, "parent"), receive()]);
		assert.equal(childWon, !parentWon);
		const winner = parentWon ? "parent" : "child";
		const expected = await state(store);
		assert.equal(expected.items.get(x)?.item.assignedTo, winner);
		assert.equal(expected.items.get(y)?.item.title, winner);
		assert.equal(expected.costs.get(x), 0.75);
		child.send("stage");
		assert.equal(await receive(), "staged");
		assert.deepEqual((await store.load()).items, expected.items);
		child.kill("SIGKILL");
		await exit;
		await clean(store);
		assert.deepEqual(await state(store), expected);
		const peer = machine(t);
		copy(store, peer);
		await clean(peer);
		assert.deepEqual(await state(peer), expected);
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await exit;
	}
}

if (process.argv[2] === "writer") await writer(process.argv[3]);
else {
	test("cutover validates, resumes archival and defers secondary migration until the baseline arrives", migration);
	test("migration preserves deep legacy paths without allowing new or restored violations", legacyDepth);
	test("interleaved writes, charges and edge removals survive replay and identity reuse", exchange);
	test("mixed deltas survive incremental import, competing edits, resolution and rebuild", compact);
	test("segmented deltas wait for complete transfers and replay on a fresh machine", rotated);
	test("invalid deltas behind pending dependencies roll back the whole import", corruption);
	test("failed export leaves a committed outbox for restart", exportRetry);
	test("concurrent GitHub PR claims conflict through resolution and replay", ownership);
	test("overlapping batches and competing decisions converge across three writers and fresh replay", conflicts);
	test("a disputed parent stays protected on either provisional branch", disputedEdge);
	test("an unrelated import preserves each local choice and conflicts block inherited guidance", localChoice);
	test("concurrent initialization, claims and charges serialize; a killed writer leaves no changes", concurrency);
}
