import { isDeepStrictEqual } from "node:util";
import type { Alternative, Conflict, HistoryRecord, Projection, Version } from "./history.ts";
import { isItemId, revisionOf } from "./item.ts";
import { graphLinks, selected, replayViolation } from "./replay-graph.ts";
export { prerequisites } from "./replay-graph.ts";

type Items = Map<string, Version>;
type World = { active: Set<string>; items: Items };

function sorted(ids: Iterable<string>): string[] {
	return [...new Set(ids)].sort();
}

export function resolution(conflict: Conflict, option: Alternative): Pick<HistoryRecord, "changes" | "resolution" | "requires"> {
	if (!conflict.options.some(candidate => isDeepStrictEqual(candidate, option))) throw new Error("Invalid conflict choice");
	const changes: HistoryRecord["changes"] = {};
	for (const id of conflict.ids) {
		const bases = sorted(conflict.options.flatMap(choice => choice.values[id].heads));
		changes[id] = { content: option.values[id].content, bases, before: null };
	}
	return {
		changes,
		requires: sorted(Object.values(option.values).flatMap(value => value.heads)),
		resolution: { reviewed: conflict.reviewed, accepted: option.accepted },
	};
}

/** Transfer dependencies include rejected versions. Semantic dependencies do not. */
function order(records: HistoryRecord[]) {
	const byId = new Map<string, HistoryRecord>();
	for (const record of records) {
		const prior = byId.get(record.id);
		if (prior && !isDeepStrictEqual(record, prior)) throw new Error(`Conflicting transaction ${record.id}`);
		byId.set(record.id, record);
	}
	const parents = new Map<string, string[]>();
	const children = new Map<string, string[]>();
	const waiting = new Map<string, number>();
	const pending = new Set<string>();
	const ready: string[] = [];
	for (const id of sorted(byId.keys())) {
		const record = byId.get(id)!;
		const bases = Object.values(record.changes).flatMap(change => change.bases);
		const positive = [...record.requires, ...(record.resolution?.accepted ?? bases)];
		if (record.baseline && record.baseline !== id) positive.push(record.baseline);
		parents.set(id, sorted(positive));
		const needs = sorted([...positive, ...bases, ...(record.resolution?.reviewed ?? [])]);
		if (!needs.length) ready.push(id);
		waiting.set(id, needs.length);
		for (const dep of needs) {
			if (!byId.has(dep)) pending.add(id);
			if (!children.has(dep)) children.set(dep, []);
			children.get(dep)!.push(id);
		}
	}
	for (const id of pending) for (const child of children.get(id) ?? []) pending.add(child);
	for (const id of ready) for (const child of children.get(id) ?? []) {
		const n = waiting.get(child)! - 1;
		waiting.set(child, n);
		if (n === 0) ready.push(child);
	}
	if (ready.length + pending.size !== byId.size) throw new Error("Cycle in backlog history");
	return { byId, parents, pending: sorted(pending), ready };
}

function closure(ids: Iterable<string>, links: Map<string, string[]>): Set<string> {
	const result = new Set(ids);
	for (const id of result) for (const related of links.get(id) ?? []) result.add(related);
	return result;
}

/** Equal writes from equal bases represent one logical version, but retain all
 * physical heads. A reversion has a different base and cannot erase a race. */
function versions(ready: string[], byId: Map<string, HistoryRecord>) {
	const logical = new Map<string, Map<string, number[]>>();
	const keys = new Map<string, number>();
	for (const tx of ready) {
		const record = byId.get(tx)!;
		const result = new Map<string, number[]>();
		logical.set(tx, result);
		for (const [id, change] of Object.entries(record.changes)) {
			if (!isItemId(id)) throw new Error(`Invalid backlog item ${id}`);
			if (!change.bases.length && change.before !== null) throw new Error(`Missing base revision for ${id} in ${tx}`);
			const prior = new Set<number>();
			let hasSelection = false;
			for (const base of change.bases) {
				const previous = byId.get(base)!.changes[id];
				if (!previous) throw new Error(`Missing base ${base} for ${id}`);
				if (record.resolution) {
					if (!selected(record, id, byId.get(base)!)) continue;
					hasSelection = true;
				} else if ((previous.content === null ? null : revisionOf(previous.content)) !== change.before) {
					throw new Error(`Base revision mismatch for ${id} in ${tx}`);
				}
				for (const version of logical.get(base)!.get(id)!) prior.add(version);
			}
			if (record.resolution) {
				if (!hasSelection && change.content !== null) throw new Error(`Missing selected version for ${id}`);
				result.set(id, [...prior]);
			} else {
				const key = JSON.stringify([id, [...prior].sort(), change.content]);
				if (!keys.has(key)) keys.set(key, keys.size);
				result.set(id, [keys.get(key)!]);
			}
		}
	}
	return logical;
}

export function project(records: HistoryRecord[]): Projection {
	const { byId, parents, pending, ready } = order(records);
	const logical = versions(ready, byId);
	const rejected = new Map<string, string[]>();
	const suppressed = new Set<string>();
	const dependents = new Map<string, string[]>();
	for (const tx of ready) {
		for (const parent of parents.get(tx)!) {
			if (!dependents.has(parent)) dependents.set(parent, []);
			dependents.get(parent)!.push(tx);
		}
		const decision = byId.get(tx)!.resolution;
		if (!decision) continue;
		const losers = decision.reviewed.filter(id => !decision.accepted.includes(id));
		rejected.set(tx, losers);
		for (const loser of losers) suppressed.add(loser);
	}
	// An unseen descendant revives its rejected ancestry as an explicit rival.
	const universe = closure(ready.filter(id => !suppressed.has(id)), parents);
	const transactions = ready.filter(id => universe.has(id));

	function evaluate(active: Set<string>): Items | string[] {
		for (const [decision, losers] of rejected) if (active.has(decision)) {
			const rival = losers.find(id => active.has(id));
			if (rival) return [decision, rival];
		}
		const heads = new Map<string, Set<string>>();
		const consumed = new Set<number>();
		for (const tx of transactions) {
			if (!active.has(tx)) continue;
			const record = byId.get(tx)!;
			for (const [id, change] of Object.entries(record.changes)) {
				if (!heads.has(id)) heads.set(id, new Set());
				const tips = heads.get(id)!;
				for (const base of change.bases) {
					if (!selected(record, id, byId.get(base)!)) continue;
					tips.delete(base);
					if (!record.resolution) for (const key of logical.get(base)!.get(id)!) consumed.add(key);
				}
				tips.add(tx);
			}
		}
		const items: Items = new Map();
		for (const [id, tips] of heads) {
			const live = [...tips].filter(tx => {
				const keys = logical.get(tx)!.get(id)!;
				return keys.length ? keys.some(key => !consumed.has(key)) : tips.size === 1;
			});
			if (!live.length) live.push(...tips);
			const content = byId.get(live[0])!.changes[id].content;
			const rival = live.find(tx => byId.get(tx)!.changes[id].content !== content);
			if (rival) return [live[0], rival];
			items.set(id, { content, heads: live.sort() });
		}
		const invalid = replayViolation(items, byId);
		if (!invalid) return items;
		const witness = invalid.ids.flatMap(id => items.get(id)?.heads ?? []);
		const ancestors = closure(witness.flatMap(id => parents.get(id)!), parents);
		const rivals = sorted(witness.filter(id => !ancestors.has(id)));
		if (rivals.length < 2) throw new Error(invalid.message);
		return rivals;
	}

	// Prioritize one whole branch at a time. Removing a transaction removes all
	// its dependents. The final pass restores compatible work (A+C vs B on X+Y).
	const tips = new Set(transactions.filter(tx => !dependents.get(tx)?.some(child => universe.has(child))));
	const seeds = new Set<string>();
	const omissions = new Set<string>();
	function choose(seed?: string, omit?: string): World {
		const keep = closure(seed ? [seed] : [], parents);
		let active = new Set(universe);
		const remove = (tx: string) => {
			for (const id of closure([tx], dependents)) active.delete(id);
		};
		if (omit) remove(omit);
		let items = evaluate(active);
		while (Array.isArray(items)) {
			for (const rival of items) {
				if (tips.has(rival)) seeds.add(rival);
				if (items.length > 2) omissions.add(rival);
			}
			const loser = items.reverse().find(id => !keep.has(id));
			if (!loser) throw new Error(`Inconsistent backlog transaction ${seed}`);
			remove(loser);
			items = evaluate(active);
		}
		// Restoring a later edge removal can make an earlier candidate valid.
		let size: number;
		do {
			size = active.size;
			for (const tx of [...transactions].reverse()) {
				if (active.has(tx)) continue;
				const candidate = new Set([...active, ...closure([tx], parents)]);
				const result = evaluate(candidate);
				if (Array.isArray(result)) continue;
				active = candidate;
				items = result;
			}
		} while (size !== active.size);
		return { active, items };
	}
	const first = choose();
	if (first.active.size === universe.size) return { pending, items: first.items, conflicts: [] };
	const alternatives: World[] = [];
	const covered = new Set(first.active);
	const tried = new Set<string>();
	const omitted = new Set<string>();
	for (;;) {
		const seed = [...seeds].find(tx => !tried.has(tx));
		const omit = seed ? undefined : [...omissions].find(tx => !omitted.has(tx));
		const missing = !seed && !omit ? [...tips].find(tx => !covered.has(tx)) : undefined;
		if (!seed && !omit && !missing) break;
		if (seed) tried.add(seed);
		if (omit) omitted.add(omit);
		const world = choose(seed ?? missing, omit);
		alternatives.push(world);
		for (const tx of world.active) covered.add(tx);
	}
	return { pending, items: first.items, conflicts: conflicts(first, alternatives, transactions, byId) };
}

/** Differences from the same provisional world isolate independent choices. */
function conflicts(first: World, alternatives: World[], transactions: string[], byId: Map<string, HistoryRecord>): Conflict[] {
	const groups: { ids: Set<string>; reviewed: Set<string> }[] = [];
	const differences = alternatives.map(world => transactions.filter(tx => first.active.has(tx) !== world.active.has(tx)));
	const contested = new Set(differences.flat());
	for (const tx of contested) {
		const links = byId.get(tx)!.requires.filter(id => contested.has(id));
		if (links.length) differences.push([tx, ...links]);
	}
	differences.push(...graphLinks([first, ...alternatives].map(world => world.items), [...contested].map(tx => byId.get(tx)!)));
	for (const difference of differences) {
		const reviewed = new Set(difference);
		if (!reviewed.size) continue;
		const ids = new Set([...reviewed].flatMap(tx => Object.keys(byId.get(tx)!.changes)));
		for (let i = groups.length - 1; i >= 0; i--) {
			const group = groups[i];
			if (![...group.ids].some(id => ids.has(id))) continue;
			for (const id of group.ids) ids.add(id);
			for (const tx of group.reviewed) reviewed.add(tx);
			groups.splice(i, 1);
		}
		groups.push({ ids, reviewed });
	}
	return groups.map(group => {
		const ids = sorted(group.ids);
		const reviewed = sorted(group.reviewed);
		const options = new Map<string, Alternative>();
		for (const { active, items } of [first, ...alternatives]) {
			const accepted = reviewed.filter(tx => active.has(tx));
			const values = Object.fromEntries(ids.map(id => [id, items.get(id) ?? { content: null, heads: [] }]));
			options.set(JSON.stringify(accepted), { accepted, values });
		}
		return { ids, reviewed, options: [...options.values()] };
	}).sort((a, b) => a.ids[0] < b.ids[0] ? -1 : 1);
}
