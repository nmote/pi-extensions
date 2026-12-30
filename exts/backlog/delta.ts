import type { Change, Delta, HistoryRecord, StoredRecord, Version } from "./history.ts";
import { parseItem, revisionOf } from "./item.ts";

const block = 64;
const itemLimit = 16 * 1024 * 1024;
const transactionLimit = 4 * itemLimit;

function diff(base: string, target: string): Delta {
	const index = new Map<string, number[]>();
	for (let i = 0; i + block <= base.length; i += block) {
		const key = base.slice(i, i + block);
		const offsets = index.get(key);
		if (!offsets) index.set(key, [i]);
		else if (offsets.length < 8) offsets.push(i);
	}
	const delta: Delta = [];
	let emitted = 0;
	for (let i = 0; i + block <= target.length;) {
		const offsets = index.get(target.slice(i, i + block));
		if (!offsets) { i++; continue; }
		let start = i, source = 0, length = 0;
		for (const offset of offsets) {
			let left = 0, right = block;
			while (i - left > emitted && offset > left && target[i - left - 1] === base[offset - left - 1]) left++;
			while (i + right < target.length && target[i + right] === base[offset + right]) right++;
			if (left + right > length) {
				start = i - left;
				source = offset - left;
				length = left + right;
			}
		}
		if (start > emitted) delta.push(target.slice(emitted, start));
		delta.push([source, length]);
		emitted = i = start + length;
	}
	if (emitted < target.length) delta.push(target.slice(emitted));
	return delta;
}

function expand(base: string, delta: Delta) {
	return delta.map(op => typeof op === "string" ? op : base.slice(op[0], op[0] + op[1])).join("");
}

export function encode(record: HistoryRecord, previous: Map<string, Version>, head: (id: string) => StoredRecord | undefined): StoredRecord {
	if (record.migration || record.resolution) return record;
	const changes: StoredRecord["changes"] = {};
	let remaining = transactionLimit;
	for (const [id, change] of Object.entries(record.changes)) {
		changes[id] = change;
		const { bases, before, content } = change;
		const base = previous.get(id)?.content;
		if (!base || !before || !content || bases.length !== 1 || content.length > Math.min(itemLimit, remaining)) continue;
		const prior = head(bases[0]);
		if (!prior || prior.writer !== record.writer || prior.seq >= record.seq) continue;
		const source = prior.changes[id];
		if (!source || ("content" in source ? source.content !== base : source.after !== before)) continue;
		const candidate = { bases, before, after: revisionOf(content), delta: diff(base, content) };
		if (Buffer.byteLength(JSON.stringify(candidate)) >= Buffer.byteLength(JSON.stringify(change))) continue;
		if (expand(base, candidate.delta) !== content) throw new Error(`Delta verification failed for ${id}`);
		changes[id] = candidate;
		remaining -= content.length;
	}
	return remaining === transactionLimit ? record : { ...record, version: 2, changes };
}

function outputLength(base: string, delta: Delta) {
	let length = 0;
	for (const op of delta) {
		if (typeof op === "string") length += op.length;
		else {
			if (!Array.isArray(op) || op.length !== 2 || !Number.isSafeInteger(op[0]) || !Number.isSafeInteger(op[1]) ||
				op[0] < 0 || op[1] <= 0 || op[0] > base.length - op[1]) throw new Error("Invalid backlog delta copy");
			length += op[1];
		}
		if (length > itemLimit) throw new Error("Backlog delta exceeds item limit");
	}
	return length;
}

/** Decode even causally pending records. Only earlier records from this writer can supply text. */
export function decode(record: StoredRecord, earlier: Map<string, HistoryRecord>): HistoryRecord {
	if (record.version === 1) return record;
	const changes: Record<string, Change> = {};
	let remaining = transactionLimit;
	const bases = new Map<string, string>();
	for (const [id, change] of Object.entries(record.changes)) {
		if ("content" in change) continue;
		const prior = earlier.get(change.bases[0]);
		const base = prior?.changes[id]?.content;
		if (!prior || prior.writer !== record.writer || prior.seq >= record.seq || !base || revisionOf(base) !== change.before) {
			throw new Error(`Invalid backlog delta base for ${id} in ${record.id}`);
		}
		remaining -= outputLength(base, change.delta);
		if (remaining < 0) throw new Error("Backlog deltas exceed transaction limit");
		bases.set(id, base);
	}
	for (const [id, change] of Object.entries(record.changes)) {
		if ("content" in change) changes[id] = change;
		else {
			const content = expand(bases.get(id)!, change.delta);
			if (revisionOf(content) !== change.after) throw new Error(`Invalid backlog delta revision for ${id} in ${record.id}`);
			parseItem(id, content);
			changes[id] = { bases: change.bases, before: change.before, content };
		}
	}
	return { ...record, version: 1, changes };
}
