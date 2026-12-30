import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { meta, setMeta } from "./db.ts";
import { decode, encode } from "./delta.ts";
import type { Alternative, Conflict, CostEntry, HistoryRecord, StoredRecord, Version } from "./history.ts";
import { isItemId, parseItem, revisionOf } from "./item.ts";
import { prerequisites, project, resolution } from "./replay.ts";

export function versions(db: DatabaseSync): Map<string, Version> {
	return new Map(db.prepare("SELECT * FROM items ORDER BY id").all().map(row => [String(row.id), {
		content: row.content as string | null, heads: JSON.parse(String(row.heads)),
	}]));
}

export function conflicts(db: DatabaseSync): Conflict[] {
	return JSON.parse(meta(db, "conflicts") ?? "[]");
}

export function transaction(db: DatabaseSync): HistoryRecord {
	const writer = meta(db, "writer")!;
	const last = db.prepare("SELECT max(seq) AS seq FROM history WHERE writer=?").get(writer)!;
	return { version: 1, id: randomUUID(), writer, seq: Number(last.seq) + 1,
		baseline: meta(db, "baseline"), changes: {}, requires: [] };
}

export function remember(db: DatabaseSync, record: StoredRecord, local: boolean) {
	db.prepare("INSERT INTO history VALUES (?,?,?,?,?)").run(record.id, record.writer, record.seq, JSON.stringify(record), Number(local));
}

export function addCharges(db: DatabaseSync, charges: CostEntry[]): CostEntry[] {
	const added: CostEntry[] = [];
	const insert = db.prepare("INSERT OR IGNORE INTO charges VALUES (?,?,?,?)");
	const existing = db.prepare("SELECT item,cost FROM charges WHERE session=? AND entry=?");
	for (const charge of charges) {
		const { session, entry, item, cost } = charge;
		if (![session, entry, item].every(value => typeof value === "string") || !Number.isFinite(cost)) {
			throw new Error("Invalid backlog charge");
		}
		if (insert.run(session, entry, item, cost).changes) added.push(charge);
		else {
			const previous = existing.get(session, entry)!;
			if (previous.item !== item || previous.cost !== cost) throw new Error(`Conflicting charge ${session}/${entry}`);
		}
	}
	return added;
}

function apply(db: DatabaseSync, items: Map<string, Version>) {
	const replace = db.prepare("INSERT OR REPLACE INTO items VALUES (?,?,?)");
	for (const [id, { content, heads }] of items) replace.run(id, content, JSON.stringify(heads));
}

export function change(db: DatabaseSync, writes: Record<string, string | null>) {
	const previous = versions(db);
	const record = transaction(db);
	const updates = new Map<string, Version>();
	for (const [id, content] of Object.entries(writes)) {
		if (!isItemId(id)) throw new Error(`Invalid item ID ${id}`);
		if (content !== null) parseItem(id, content);
		const prior = previous.get(id);
		if ((prior?.content ?? null) === content) continue;
		record.changes[id] = { content, bases: prior?.heads ?? [], before: prior?.content ? revisionOf(prior.content) : null };
		updates.set(id, { content, heads: [record.id] });
	}
	if (!updates.size) return;
	const effective = Object.fromEntries(Array.from(updates, ([id, value]) => [id, value.content]));
	record.requires = prerequisites(previous, effective, () => itemHistory(db));
	const head = db.prepare("SELECT body FROM history WHERE id=?");
	remember(db, encode(record, previous, id => {
		const row = head.get(id);
		return row && JSON.parse(String(row.body));
	}), true);
	const unresolved = conflicts(db);
	if (!unresolved.length) return apply(db, updates);
	// A valid change to the provisional graph can invalidate a different alternative.
	rebuild(db);
	if (!isDeepStrictEqual(conflicts(db), unresolved)) {
		throw new Error("Change affects an unresolved backlog conflict; review /backlog-conflicts first");
	}
}

function itemHistory(db: DatabaseSync): HistoryRecord[] {
	const records = new Map<string, HistoryRecord>();
	const rows = db.prepare(`SELECT body FROM history WHERE json_extract(body,'$.charges') IS NULL
		OR json_extract(body,'$.migration')=1 ORDER BY writer,seq`);
	for (const row of rows.iterate()) {
		const record = decode(JSON.parse(String(row.body)), records);
		records.set(record.id, record);
	}
	return [...records.values()];
}

/** Charges never participate in item conflicts or require item replay. */
export function rebuild(db: DatabaseSync): string[] {
	const old = versions(db);
	// Projection order is replica-independent. Preserve the user's local choice across unrelated imports.
	const preferred = new Map(conflicts(db).flatMap(group => Object.entries(group.options[0].values)));
	const result = project(itemHistory(db));
	for (const conflict of result.conflicts) {
		const local = conflict.options.findIndex(option => conflict.ids.every(id =>
			(option.values[id]?.content ?? null) === ((preferred.get(id) ?? old.get(id))?.content ?? null)));
		if (local > 0) conflict.options.unshift(...conflict.options.splice(local, 1));
	}
	db.exec("DELETE FROM items");
	apply(db, result.items);
	setMeta(db, "conflicts", JSON.stringify(result.conflicts));
	setMeta(db, "pending", JSON.stringify(result.pending));
	return result.pending;
}

export function decide(db: DatabaseSync, expected: Conflict, choice: Alternative) {
	const current = conflicts(db).find(conflict => isDeepStrictEqual(conflict, expected));
	const selected = current?.options.find(option => isDeepStrictEqual(option, choice));
	if (!current || !selected) throw new Error("Conflict changed; reopen /backlog-conflicts");
	const record = { ...transaction(db), ...resolution(current, selected) };
	remember(db, record, true);
	rebuild(db);
	const actual = versions(db);
	if (conflicts(db).some(c => c.ids.some(id => current.ids.includes(id))) || current.ids.some(id =>
		(actual.get(id)?.content ?? null) !== (selected.values[id]?.content ?? null))) {
		throw new Error("Resolution no longer valid; sync and review alternatives again");
	}
}
