import assert from "node:assert/strict";
import { test } from "node:test";
import type { Conflict, HistoryRecord } from "./history.ts";
import { formatItem, revisionOf, type BacklogItem } from "./item.ts";
import { prerequisites, project, resolution } from "./replay.ts";

const x = "xxxxxx", y = "yyyyyy", z = "zzzzzz";
function item(title: string, fields: Partial<BacklogItem> = {}) {
	return formatItem({ id: x, status: "open", repos: ["/repo"], created: "2026", updated: "2026", body: "", title, ...fields });
}

function write(id: string, history: HistoryRecord[], writes: Record<string, string | null>): HistoryRecord {
	const { items } = project(history);
	const record: HistoryRecord = { version: 1, writer: id, seq: 1, id, changes: {}, requires: prerequisites(items, writes, () => history) };
	for (const [key, content] of Object.entries(writes)) {
		const old = items.get(key);
		record.changes[key] = { bases: old?.heads ?? [], content, before: old?.content ? revisionOf(old.content) : null };
	}
	return record;
}

function decide(id: string, conflict: Conflict, accept: string): HistoryRecord {
	const option = conflict.options.find(candidate => candidate.accepted.includes(accept));
	assert.ok(option, `No option accepts ${accept}`);
	return { version: 1, writer: id, seq: 1, id, ...resolution(conflict, option) };
}

function choices(records: HistoryRecord[], expected: string[][]) {
	const result = project(records);
	assert.deepEqual(project([...records].reverse()), result);
	assert.deepEqual(result.pending, []);
	assert.equal(result.conflicts.length, 1);
	const [conflict] = result.conflicts;
	assert.deepEqual(conflict.options.map(option => option.accepted).sort(), expected.sort());
	for (const option of conflict.options) {
		const decision: HistoryRecord = { version: 1, writer: "replay", seq: 1, id: "replay", ...resolution(conflict, option) };
		const resolved = project([decision, ...records]);
		assert.deepEqual(resolved.conflicts, []);
		for (const id of conflict.ids) assert.deepEqual(resolved.items.get(id), { content: option.values[id].content, heads: [decision.id] });
	}
	return conflict;
}

const base = write("base", [], { [x]: item("x"), [y]: item("y"), [z]: item("z") });
const a = write("a", [base], { [x]: item("a") });
const b = write("b", [base], { [x]: item("b") });

test("causal replay spans writers; a missing edge removal blocks deletion, not unrelated work", () => {
	const ref = write("ref", [base], { [x]: item("ref", { dependsOn: [y] }) });
	const clear = write("clear", [base, ref], { [x]: item("clear") });
	const edit = write("edit", [base, ref, clear], { [x]: item("edit") });
	const del = write("delete", [base, ref, clear, edit], { [y]: null });
	assert.deepEqual(del.requires, [clear.id]);
	const other = { ...write("other", [base], { [z]: item("independent") }), writer: ref.writer, seq: 2 };
	const incomplete = project([edit, other, ref, del, base]);
	assert.deepEqual(incomplete.pending, ["delete", "edit"]);
	assert.equal(incomplete.items.get(z)?.content, item("independent"));
	const complete = project([edit, other, ref, del, base, clear, ref]);
	assert.deepEqual(complete.items.get(y), { content: null, heads: ["delete"] });
	assert.equal(complete.items.get(x)?.content, item("edit"));
});

test("nested handoff steering and receipt require the respective peer histories", () => {
	const tree = write("tree", [], { [x]: item("root"), [y]: item("middle", { parent: x }), [z]: item("child", { parent: y }) });
	const root = write("root", [tree], { [x]: item("follow-up") });
	const reply = write("reply", [tree, root], { [z]: item("child", { parent: y, bakery: { handoffTo: x, threads: [{
		id: "thread", kind: "question", participants: [z, x], messages: [{ action: "message", id: "reply", author: z, at: "1", text: "Fixed" }],
	}] } }) });
	const receipt = write("receipt", [tree, root, reply], { [x]: item("follow-up", { bakery: {
		seenQuestions: [{ thread: "thread", origin: z, version: 1, head: "reply" }],
	} }) });
	assert.deepEqual(project([tree, reply]).pending, ["reply"]);
	assert.deepEqual(project([tree, root, receipt]).pending, ["receipt"]);
	assert.deepEqual(project([receipt, reply, root, tree]).pending, []);
});

test("deletion cannot resurrect an edge removal on a rejected branch", () => {
	const ref = write("ref", [base], { [x]: item("ref", { dependsOn: [y] }) });
	const clear = write("clear", [base, ref], { [x]: item("clear") });
	const history = [base, a, ref, clear];
	const keep = decide("keep", project(history).conflicts[0], a.id);
	const del = write("delete", [...history, keep], { [y]: null });
	assert.ok(!del.requires.includes(clear.id));
	const result = project([del, keep, ...history]);
	assert.deepEqual(result.conflicts, []);
	assert.deepEqual(result.items.get(y), { content: null, heads: [del.id] });
});

test("crossed writer histories replay final edges without exposing a transient cycle", () => {
	const left = write("left", [base], { [x]: item("left", { parent: y }) });
	const right = write("right", [base], { [y]: item("right", { parent: x }) });
	choices([base, left, right], [["left"], ["right"]]);
	const detached = { ...write("detach", [base, left], { [x]: item("detached") }), writer: right.writer, seq: 2 };
	const updated = { ...write("update", [base, right], { [y]: item("updated", { parent: x }) }), writer: left.writer, seq: 2 };
	const result = project([updated, detached, left, right, base]);
	assert.deepEqual(result.conflicts, []);
	assert.equal(result.items.get(x)?.content, detached.changes[x].content);
	assert.equal(result.items.get(y)?.content, updated.changes[y].content);
});

test("overlapping batches retain compatible work; three competitors have three explicit choices", () => {
	const both = write("both", [base], { [x]: item("both"), [y]: item("both") });
	const c = write("c", [base], { [y]: null });
	choices([base, a, both, c], [["a", "c"], ["both"]]);
	choices([base, a, b, write("c", [base], { [x]: null })], [["a"], ["b"], ["c"]]);
	const one = write("one", [base], { [y]: item("one") });
	assert.deepEqual(project([base, a, b, c, one]).conflicts.map(conflict => conflict.ids), [[x], [y]]);
});

test("equivalent heads, later divergent descendants, and a reversion preserve causal identity", () => {
	const equal = write("equal", [base], { [x]: item("a") });
	assert.deepEqual(project([a, base, equal]).items.get(x)?.heads, ["a", "equal"]);
	const revert = write("revert", [base, a], { [x]: item("x") });
	assert.deepEqual(project([base, a, equal, revert]).items.get(x)?.heads, ["revert"]);
	const later = write("later", [base, equal], { [x]: item("later") });
	choices([base, a, equal, revert, later], [["revert"], ["later"]]);
	choices([base, a, revert, b], [["a", "revert"], ["b"]]);
});

test("decisions follow chosen edits, expose unseen rejected descendants, and compete portably", () => {
	const history = [base, a, b];
	const [conflict] = project(history).conflicts;
	const keep = decide("keep", conflict, "a");
	const same = decide("same", conflict, "a");
	const opposite = decide("opposite", conflict, "b");
	const next = write("next", [base, a], { [x]: item("next") });
	const unseen = write("unseen", [base, b], { [z]: item("depends", { parent: x }) });
	assert.deepEqual(project([...history, keep, same]).items.get(x)?.heads, ["keep", "same"]);
	assert.deepEqual(project([...history, keep, next]).items.get(x)?.heads, ["next"]);
	choices([...history, keep, next, unseen], [["a", "keep", "next"], ["b", "unseen"]]);
	choices([...history, keep, opposite], [["a", "keep"], ["b", "opposite"]]);
});

test("depth overflow across two valid subtree moves excludes neither unrelated ancestry nor whole roots", () => {
	const [p, q, r] = ["pppppp", "qqqqqq", "rrrrrr"];
	const forest = write("forest", [], {
		[x]: item("x"), [y]: item("y", { parent: x }), [z]: item("z"),
		[p]: item("p", { parent: z }), [q]: item("q"), [r]: item("r", { parent: q }),
	});
	const middle = write("middle", [forest], { [z]: item("z", { parent: y }) });
	const lower = write("lower", [forest], { [q]: item("q", { parent: p }) });
	const conflict = choices([forest, lower, middle], [["lower"], ["middle"]]);
	assert.deepEqual(conflict.ids, [q, z]);
});

test("choices that can form a cycle across two independently disputed items must be reviewed together", () => {
	const plain = write("plain", [base], { [y]: item("plain") });
	const forward = write("forward", [base], { [x]: item("forward", { dependsOn: [y] }) });
	const reverse = write("reverse", [base], { [y]: item("reverse", { dependsOn: [x] }) });
	choices([base, a, plain, forward, reverse], [["a", "plain"], ["a", "reverse"], ["forward", "plain"]]);
});

test("invalid unions trace a graph witness, not a whole connected component", () => {
	const edge = write("edge", [base], { [x]: item("edge", { dependsOn: [y] }) });
	const sibling = write("sibling", [base], { [z]: item("sibling", { dependsOn: [y] }) });
	const reverse = write("reverse", [base], { [y]: item("reverse", { dependsOn: [x] }) });
	choices([base, edge, sibling, reverse], [["edge"], ["reverse"]]);
	choices([base, edge, write("del", [base], { [y]: null })], [["edge"], ["del"]]);
	const middle = write("middle", [base], { [y]: item("middle", { dependsOn: [z] }) });
	const end = write("end", [base], { [z]: item("end", { dependsOn: [x] }) });
	choices([base, edge, middle, end], [["edge", "middle"], ["edge", "end"], ["end", "middle"]]);
});
