import type { CompactTask } from "../exts/background-tasks/widget.ts";
import type { BacklogItem, BacklogStore, StoreSnapshot } from "../exts/backlog/store.ts";
import { pending, type Pending, unseenCheckpoints, wakeReason } from "../exts/backlog/threads.ts";
import { nonCode } from "../exts/backlog/task.ts";
import { MissingPolicy, policy } from "./policy.ts";

export interface Dispatch {
	id: string;
	mode: "task" | "answer";
}
export type Activity =
	| { kind: "bakery" | "assistant" | "error" | "marker"; text: string }
	| { kind: "tool"; id: string; name: string; args: string; status: "running" | "success" | "error"; text: string };

export interface Run extends Dispatch {
	session?: string;
	priorMs?: number;
	suspended?: boolean;
	started: number;
	ended?: number;
	model?: string;
	tokens: number;
	cost?: number;
	activity: Activity[];
	backgroundTasks?: CompactTask[];
	discarded?: number;
	outcome?: string;
}
export interface View {
	snapshot: StoreSnapshot;
	costs: ReadonlyMap<string, number>;
	inbox: Pending[];
	active: Run[];
	recent: Run[];
	errors: Map<string, string>;
	blockers: Map<string, string>;
	missingPolicies: Set<string>;
	notice?: string;
	stopping: boolean;
	globalPaused: boolean;
	survivors: Map<string, string>;
}
export interface App {
	store: BacklogStore;
	view(): View;
	subscribe(fn: () => void): () => void;
	interrupt(id: string): void;
	toggleGlobalPause(): void;
	setPaused(id: string, paused: boolean): Promise<void>;
	retry(id: string): void;
	quit(): Promise<void>;
}

export function assigned(item?: BacklogItem) {
	return item?.assignedTo === "bakery" && (item.status === "open" || item.status === "in_progress");
}

export function deliveryMode(snapshot: StoreSnapshot, item: BacklogItem) {
	const mode = policy(item.repos[0]);
	const parent = item.parent && snapshot.items.get(item.parent)?.item;
	if (item.parent && !parent) throw new Error(`Cannot determine assignment of parent ${item.parent}`);
	if (nonCode(item.title)) return "findings";
	if (parent && parent.assignedTo === "bakery") return "branch";
	return mode;
}

export function ancestors(snapshot: StoreSnapshot, item: BacklogItem) {
	const ids = new Set<string>();
	for (let id = item.parent; id && !ids.has(id); id = snapshot.items.get(id)?.item.parent) ids.add(id);
	return ids;
}

export function pausedBy(snapshot: StoreSnapshot, item: BacklogItem) {
	if (item.bakery?.pausedAt) return item.id;
	for (const id of ancestors(snapshot, item)) if (snapshot.items.get(id)?.item.bakery?.pausedAt) return id;
}

export function dependencyBlock(snapshot: StoreSnapshot, item: BacklogItem) {
	const blocked = item.dependsOn?.filter(id => snapshot.items.get(id)?.item.status !== "done");
	if (!blocked?.length) return;
	const parents = ancestors(snapshot, item);
	return "Depends on " + blocked.map(id => {
		const status = snapshot.items.get(id)?.item.status ?? "missing";
		return `${id} (${parents.has(id) ? "ancestor cannot finish first; " : ""}${status})`;
	}).join(", ");
}

function oldest(a: BacklogItem, b: BacklogItem) {
	return a.created.localeCompare(b.created) || a.id.localeCompare(b.id);
}

export function schedule(snapshot: StoreSnapshot, errors: ReadonlyMap<string, string>, active: Iterable<string> = []) {
	const requests = pending(snapshot);
	const owed = new Set(requests.map(q => q.recipient));
	const inbox = requests.filter(q => q.recipient === "human");
	const blockers = new Map(snapshot.errors);
	const missingPolicies = new Set<string>();
	const supervisors: BacklogItem[] = [];
	const tasks: BacklogItem[] = [];
	const ancestorsOfReady = new Set<string>();
	const awakened = new Set<string>();
	const handoffs = new Set<string>();
	for (const { item } of snapshot.items.values()) {
		const { id } = item;
		const parent = item.parent && snapshot.items.get(item.parent)?.item;
		if (parent && unseenCheckpoints(parent, item).length) handoffs.add(parent.id);
		if (!assigned(item)) {
			if (owed.has(id)) blockers.set(id, `Cannot answer: ${item.status}`);
			continue;
		}
		if (pausedBy(snapshot, item)) continue;
		if (item.repos.length !== 1) {
			blockers.set(id, "Bakery requires exactly one repository");
			continue;
		}
		let mode;
		try { mode = deliveryMode(snapshot, item); }
		catch (error) {
			if (error instanceof MissingPolicy) {
				missingPolicies.add(item.repos[0]);
				blockers.set(id, "Choose delivery policy (p)");
			} else blockers.set(id, String(error));
			continue;
		}
		if (errors.has(id)) continue;
		if (owed.has(id)) supervisors.push(item);
		if (mode === "pr") { blockers.set(id, "Draft PR delivery is not available yet"); continue; }
		const dependency = dependencyBlock(snapshot, item);
		if (dependency) { blockers.set(id, dependency); continue; }
		if (item.bakery?.wait) {
			if (!wakeReason(snapshot, id)) { blockers.set(id, item.bakery.wait.reason); continue; }
			awakened.add(id);
			if (item.bakery.wait.until === "child_completed") handoffs.add(id);
		}
		tasks.push(item);
		for (const parent of ancestors(snapshot, item)) ancestorsOfReady.add(parent);
	}
	for (const request of requests) {
		if (request.recipient === "human") continue;
		const reason = errors.get(request.recipient) ?? blockers.get(request.recipient);
		if (reason && !supervisors.some(s => s.id === request.recipient)) {
			blockers.set(request.origin, `Awaiting ${request.recipient}: ${reason}`);
		}
	}
	const priority = new Set(tasks.filter(item => handoffs.has(item.id)).map(item => item.id));
	const rank = (item: BacklogItem) => priority.has(item.id) || awakened.has(item.id) ? 0 : item.status === "in_progress" ? 1 : 2;
	const reserved = new Set(active);
	const parents = new Set<string>();
	for (const id of reserved) {
		const item = snapshot.items.get(id)?.item;
		if (item) for (const parent of ancestors(snapshot, item)) parents.add(parent);
	}
	const candidates: Dispatch[] = [];
	function offer(item: BacklogItem, mode: Dispatch["mode"]) {
		const { id } = item;
		if (reserved.has(id) || parents.has(id)) return;
		const lineage = ancestors(snapshot, item);
		// Drain active descendants before resuming the outermost ready supervisor.
		for (const parent of lineage) if (reserved.has(parent) || (mode === "task" && priority.has(parent))) return;
		reserved.add(id);
		for (const parent of lineage) parents.add(parent);
		candidates.push({ id, mode });
	}
	for (const item of supervisors.sort(oldest)) offer(item, "answer");
	for (const item of tasks.sort((a, b) => rank(a) - rank(b) || oldest(a, b))) {
		if (!ancestorsOfReady.has(item.id) || priority.has(item.id)) offer(item, "task");
	}
	return { candidates, inbox, blockers, missingPolicies };
}
