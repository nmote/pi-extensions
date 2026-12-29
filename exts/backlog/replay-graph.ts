import type { HistoryRecord, Version } from "./history.ts";
import { MAX_DEPTH, parseItem, type BacklogItem } from "./item.ts";

type Graph = Map<string, BacklogItem>;

/** A multi-item transaction can be the chosen head of one item but not another. */
export function selected(record: HistoryRecord, id: string, base: HistoryRecord): boolean {
	return !record.resolution || (record.requires.includes(base.id) && record.changes[id].content === base.changes[id].content);
}

function graph(items: Map<string, Version>): Graph {
	const result: Graph = new Map();
	for (const [id, { content }] of items) if (content !== null) result.set(id, parseItem(id, content));
	return result;
}

/** Return the records responsible for the invalid path, including missing targets. */
export function violation(items: Map<string, Version>, nodes = graph(items)): string[] | undefined {
	const done = new Set<string>();
	const path = new Set<string>();
	function visit(id: string): string[] | undefined {
		if (done.has(id)) return;
		if (path.has(id)) return [...path].slice([...path].indexOf(id));
		path.add(id);
		for (const dep of nodes.get(id)!.dependsOn ?? []) {
			if (!nodes.has(dep)) return [id, dep];
			const cycle = visit(dep);
			if (cycle) return cycle;
		}
		path.delete(id);
		done.add(id);
	}
	for (const id of nodes.keys()) {
		const parents = [id];
		let parent = nodes.get(id)!.parent;
		while (parent) {
			if (!nodes.has(parent)) return [parents.at(-1)!, parent];
			if (parents.includes(parent)) return parents.slice(parents.indexOf(parent));
			if (parents.length === MAX_DEPTH) return parents;
			parents.push(parent);
			parent = nodes.get(parent)!.parent;
		}
		const cycle = visit(id);
		if (cycle) return cycle;
	}
}

function references(node?: BacklogItem): string[] {
	return [...(node?.dependsOn ?? []), ...(node?.parent ? [node.parent] : [])];
}

/** Even independently valid previews may form a cycle or exceed the depth
 * limit when selected together. Connect choices along variable graph paths. */
export function graphLinks(worlds: Map<string, Version>[], records: HistoryRecord[]): string[][] {
	const contested = new Map<string, string>();
	for (const record of records) for (const id of Object.keys(record.changes)) contested.set(id, record.id);
	const links: string[][] = [];
	const dependencies = new Map<string, Set<string>>();
	const parents = new Map<string, Set<string>>();
	const changedParents = new Set<string>();
	const missing = new Set<string>();
	const possible = new Map<string, Set<string>>();
	function add(id: string, content?: string | null) {
		if (!content) missing.add(id);
		else {
			if (!possible.has(id)) possible.set(id, new Set());
			possible.get(id)!.add(content);
		}
	}
	for (const [id, value] of worlds[0]) add(id, value.content);
	for (const items of worlds) for (const id of contested.keys()) add(id, items.get(id)?.content);
	for (const record of records) for (const [id, change] of Object.entries(record.changes)) add(id, change.content);
	for (const [id, contents] of possible) {
		const variants = [...contents].map(content => parseItem(id, content));
		dependencies.set(id, new Set(variants.flatMap(node => node.dependsOn ?? [])));
		parents.set(id, new Set(variants.flatMap(node => node.parent ? [node.parent] : [])));
		if (missing.has(id) || variants.some(node => node.parent !== variants[0].parent)) changedParents.add(id);
	}
	for (const [id, tx] of contested) {
		for (const edges of [dependencies, parents]) {
			const reachable = new Set(edges.get(id));
			for (const target of reachable) {
				if (missing.has(target) && contested.has(target) && edges.get(id)?.has(target)) links.push([tx, contested.get(target)!]);
				for (const next of edges.get(target) ?? []) reachable.add(next);
			}
			if (edges === dependencies ? !reachable.has(id) : !changedParents.has(id)) continue;
			for (const target of reachable) {
				if (edges === parents && !changedParents.has(target)) continue;
				if (contested.has(target)) links.push([tx, contested.get(target)!]);
			}
		}
	}
	return links;
}

/** Capture graph reads, not every version returned by a snapshot scan. */
export function prerequisites(items: Map<string, Version>, writes: Record<string, string | null>,
	history?: () => HistoryRecord[]): string[] {
	const after = new Map(items);
	for (const [id, content] of Object.entries(writes)) after.set(id, { content, heads: [] });
	const nodes = graph(after);
	const invalid = violation(after, nodes);
	if (invalid) throw new Error(`Invalid backlog graph: ${invalid.join(" -> ")}`);
	const required = new Set<string>();
	const removedTargets = new Set<string>();
	const moved = new Set<string>();
	function read(id: string) {
		for (const head of after.get(id)?.heads ?? []) required.add(head);
	}
	for (const [id, content] of Object.entries(writes)) {
		if (content === null) {
			removedTargets.add(id);
			continue;
		}
		const node = nodes.get(id)!;
		const prior = items.get(id)?.content;
		const old = prior ? parseItem(id, prior) : undefined;
		for (const target of references(node)) read(target);
		if (node.parent && node.parent !== old?.parent) {
			for (let parent: string | undefined = node.parent; parent; parent = nodes.get(parent)?.parent) read(parent);
			if (old) moved.add(id);
		}
		const todo = new Set(node.dependsOn?.filter(dep => !old?.dependsOn?.includes(dep)));
		for (const dep of todo) {
			read(dep);
			for (const next of nodes.get(dep)?.dependsOn ?? []) todo.add(next);
		}
	}
	for (const id of moved) {
		for (const [child, node] of nodes) if (node.parent === id) {
			read(child);
			moved.add(child);
		}
	}
	// An absent edge can be a positive prerequisite: deleting a referenced item,
	// or moving a subtree after detaching children that would exceed the limit.
	if (history && (removedTargets.size || moved.size)) {
		const records = new Map(history().map(record => [record.id, record]));
		for (const [id, { heads }] of after) {
			const todo = new Set(heads);
			for (const tx of todo) {
				const record = records.get(tx)!;
				for (const base of record.changes[id].bases) {
					const previous = records.get(base)!;
					const content = previous.changes[id].content;
					const prior = content ? parseItem(id, content) : undefined;
					if (references(prior).some(ref => removedTargets.has(ref)) ||
						(prior?.parent && moved.has(prior.parent) && !moved.has(id))) required.add(tx);
					// A decision can remove an edge, but only selected heads supply its ancestry.
					else if (selected(record, id, previous)) todo.add(base);
				}
			}
		}
	}
	return [...required].sort();
}
