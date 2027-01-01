import { dependencySatisfied } from "../exts/backlog/item.ts";
import type { StoreSnapshot } from "../exts/backlog/store.ts";
import { handoffParent, type Pending } from "../exts/backlog/threads.ts";

interface Edge { id: string; via: string; message?: boolean }
interface Rule { all: Edge[]; any: Edge[] }

// Only eligible, idle tasks participate. Other sources (humans, pauses,
// failures, running workers) can make progress outside this wait graph.
export function stalled(snapshot: StoreSnapshot, requests: Pending[], idle: Map<string, boolean>) {
	const rules = new Map<string, Rule>();
	for (const [id, waiting] of idle) {
		const item = snapshot.items.get(id)!.item;
		const all = (item.dependsOn ?? []).filter(key => !dependencySatisfied(snapshot.items.get(key)?.item))
			.map(id => ({ id, via: "requires" }));
		const any: Edge[] = [];
		if (waiting) {
			if (item.bakery?.pullRequests?.length) any.push({ id: "human", via: "awaits PR refresh or authorization from" });
			for (const q of requests) if (q.origin === id) {
				any.push({ id: q.recipient, via: `needs answer to ${q.thread.id} from`, message: q.recipient !== "human" });
			}
			for (const { item: child } of snapshot.items.values()) {
				if ((child.parent === id || handoffParent(snapshot, child) === id) && child.status !== "done" && child.status !== "dropped") {
					any.push({ id: child.id, via: "awaits child" });
				}
			}
		}
		rules.set(id, { all, any });
	}
	const live = (edge: Edge) => !rules.has(edge.id);
	let changed;
	do {
		changed = false;
		for (const [id, { all, any }] of rules) {
			// A worker reply can wake the requester for independent work even while blocked.
			if (all.every(live) ? !any.length || any.some(live) : any.some(edge => edge.message && live(edge))) {
				rules.delete(id);
				changed = true;
			}
		}
	} while (changed);

	const blocked = new Map<string, Edge[]>();
	for (const [id, { all, any }] of rules) {
		const edges = all.filter(e => !live(e));
		edges.push(...(any.some(live) ? any.filter(edge => edge.message) : any));
		blocked.set(id, edges);
	}
	return blocked;
}

function reachable(blocked: Map<string, Edge[]>, start: string) {
	const reached = new Set([start]);
	for (const id of reached) for (const edge of blocked.get(id)!) reached.add(edge.id);
	return reached;
}

// Recover at a participant in a closed cycle, not a downstream waiter.
export function recoveryGroups(blocked: Map<string, Edge[]>) {
	const paths = new Map(Array.from(blocked.keys(), id => [id, reachable(blocked, id)]));
	const groups = [];
	for (const [id, reached] of paths) {
		if (![...reached].every(other => paths.get(other)?.has(id))) continue;
		const lines = [...reached].flatMap(key => blocked.get(key)!.map(edge => `${key} ${edge.via} ${edge.id}`));
		const reason = `Wait deadlock: ${lines.sort().join("; ")}. Resolve the blocking relationships or ask for help.`;
		groups.push({ reached, reason });
		for (const other of reached) paths.delete(other);
	}
	return groups;
}
