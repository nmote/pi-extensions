import { createHash } from "node:crypto";
import type { CompactTask } from "../exts/background-tasks/widget.ts";
import { dependencySatisfied } from "../exts/backlog/item.ts";
import type { Conflict } from "../exts/backlog/history.ts";
import type { BacklogItem, BacklogStore, StoreSnapshot } from "../exts/backlog/store.ts";
import { freshRecipients, handoffParent, pending, type Pending, unseenCheckpoints, wakeReason } from "../exts/backlog/threads.ts";
import { nonCode } from "../exts/backlog/task.ts";
import { branchParent } from "../exts/bakery/start.ts";
import { MissingPolicy, policy } from "./policy.ts";
import type { PRMonitor } from "./pr-monitor.ts";
import { recoveryGroups, stalled } from "./waits.ts";

export interface Dispatch {
	id: string;
	recovery?: string;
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
	fresh?: ReadonlySet<string>;
	active: Run[];
	recent: Run[];
	errors: Map<string, string>;
	errorVersions?: Map<string, number>;
	blockers: Map<string, string>;
	missingPolicies: Set<string>;
	warnings: string[];
	conflicts: Conflict[];
	notice?: string;
	stopping: boolean;
	globalPaused: boolean;
	survivors: Map<string, string>;
}
export interface App {
	store: BacklogStore;
	prs: PRMonitor;
	view(): View;
	subscribe(fn: () => void): () => void;
	interrupt(id: string): void;
	toggleGlobalPause(): void;
	setPaused(id: string, paused: boolean, expected?: string | null): Promise<void>;
	retry(id: string): void;
	quit(): Promise<void>;
}

export function warningBanner(view: Pick<View, "warnings" | "conflicts">) {
	const ids = [...new Set(view.conflicts.flatMap(conflict => conflict.ids))].sort();
	const lines = [...view.warnings];
	if (ids.length) lines.push(`Unresolved backlog conflicts affect ${ids.join(", ")}. Run /backlog-conflicts in Pi to review and resolve; affected Bakery work is blocked.`);
	if (!lines.length) return;
	const key = createHash("sha256").update(JSON.stringify([view.warnings, view.conflicts])).digest("hex");
	return { key, text: lines.join("\n") };
}

export function assigned(item?: BacklogItem, fresh?: ReadonlySet<string>) {
	return item?.assignedTo === "bakery" && (item.status === "open" || item.status === "in_progress" ||
		(item.status === "in_review" && (!!item.bakery?.followUp || !!fresh?.has(item.id) || !!item.bakery?.supervision?.some(pr => pr.pending) || item.bakery?.wait?.ready === "pr")));
}

export function isExecutionRoot(snapshot: StoreSnapshot, item: BacklogItem) {
	return !item.parent || snapshot.items.get(item.parent)?.item.assignedTo !== "bakery";
}

export function deliveryMode(snapshot: StoreSnapshot, item: BacklogItem) {
	const mode = policy(item.repos[0]);
	const parent = branchParent(snapshot, item);
	const delivery = nonCode(item.title) ? "findings" : parent ? "branch" : mode;
	if (item.bakery?.handoffTo && (mode !== "pr" || parent?.id !== item.bakery.handoffTo || delivery !== "branch")) {
		throw new Error(`PR handoff authority changed for ${item.id}`);
	}
	if (delivery !== "pr" && item.bakery?.pullRequests?.length) {
		throw new Error(`PR delivery authority changed for ${item.id}`);
	}
	const published = item.bakery?.deliveries?.at(-1);
	if (item.status === "in_review" && published && !item.bakery?.pullRequests?.length) {
		const expected = !published.commit ? "findings" : published.branch === `bakery-${item.id}` ? "branch" : "local";
		if (delivery !== expected) throw new Error(`Delivery authority changed for ${item.id}`);
	}
	return delivery;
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

export function dependencyBlock(snapshot: StoreSnapshot, item: BacklogItem, label = (id: string) => id) {
	const blocked = item.dependsOn?.filter(id => !dependencySatisfied(snapshot.items.get(id)?.item));
	if (!blocked?.length) return;
	const parents = ancestors(snapshot, item);
	return "Depends on " + blocked.map(id => {
		const status = snapshot.items.get(id)?.item.status ?? "missing";
		return `${label(id)} (${parents.has(id) ? "ancestor cannot finish first; " : ""}${status})`;
	}).join(", ");
}

function oldest(a: BacklogItem, b: BacklogItem) {
	return a.created.localeCompare(b.created) || a.id.localeCompare(b.id);
}

export function schedule(snapshot: StoreSnapshot, errors: ReadonlyMap<string, string>, active: Iterable<string> = []) {
	const requests = pending(snapshot);
	const owed = new Set(requests.map(q => q.recipient));
	const fresh = freshRecipients(snapshot);
	const idle = new Map<string, boolean>();
	const inbox = requests.filter(q => q.recipient === "human");
	const blockers = new Map(snapshot.errors);
	for (const [id, reason] of snapshot.blocked ?? []) blockers.set(id, reason);
	const missingPolicies = new Set<string>();
	const policyWarnings = new Set<string>();
	const recipients: BacklogItem[] = [];
	const tasks: BacklogItem[] = [];
	const reserved = new Set(active);
	const awakened = new Set<string>();
	const handoffs = new Set<string>();
	for (const { item } of snapshot.items.values()) {
		const { id } = item;
		if (snapshot.blocked?.has(id)) continue;
		const parentId = handoffParent(snapshot, item);
		const parent = parentId && snapshot.items.get(parentId)?.item;
		if (parent && unseenCheckpoints(parent, item).length) handoffs.add(parent.id);
		// Legacy review workers rested without a wait after acknowledging child delivery.
		const completion = item.status === "in_review" && item.bakery?.seenChildren?.some(seen => {
			const child = snapshot.items.get(seen.id)?.item;
			return child?.parent === id && (child.status === "done" || child.status === "dropped") &&
				(seen.status !== child.status || seen.deliveries !== (child.bakery?.deliveries?.length ?? 0) ||
					seen.completions !== child.bakery?.completions?.length);
		});
		if (!assigned(item, fresh) && !(completion && item.assignedTo === "bakery")) {
			if (owed.has(id)) blockers.set(id, `Cannot answer: ${item.status}`);
			continue;
		}
		if (pausedBy(snapshot, item)) continue;
		try { deliveryMode(snapshot, item); }
		catch (error) {
			if (error instanceof MissingPolicy) {
				missingPolicies.add(item.repos[0]);
				blockers.set(id, "Missing delivery policy");
			} else {
				blockers.set(id, String(error));
				policyWarnings.add(`Pickup blocked: ${error}`);
			}
			continue;
		}
		if (errors.has(id) || reserved.has(id)) continue;
		const wake = wakeReason(snapshot, id);
		if (fresh.has(id) || wake === "question") { recipients.push(item); continue; }
		const wait = !wake && item.bakery?.wait;
		idle.set(id, !!wait);
		const dependency = dependencyBlock(snapshot, item);
		if (dependency) { blockers.set(id, dependency); continue; }
		if (wait) { blockers.set(id, wait.reason); continue; }
		if (wake) awakened.add(id);
		if (wake === "handoff") handoffs.add(id);
		tasks.push(item);
	}
	for (const request of requests) {
		if (request.recipient === "human" || !idle.get(request.origin)) continue;
		const reason = errors.get(request.recipient) ?? blockers.get(request.recipient);
		if (reason) blockers.set(request.origin, `Awaiting ${request.recipient}: ${reason}`);
	}
	const candidates: Dispatch[] = recipients.sort(oldest).map(({ id }) => ({ id }));
	const deadlocks = recoveryGroups(stalled(snapshot, requests, idle));
	for (const { reached, reason } of deadlocks) {
		const participants = [...reached].flatMap(id => {
			const stored = snapshot.items.get(id);
			return stored ? [stored.item] : [];
		});
		const supervisor = participants.filter(item => owed.has(item.id) || participants.some(child => handoffParent(snapshot, child) === item.id))
			.sort((a, b) => ancestors(snapshot, a).size - ancestors(snapshot, b).size || oldest(a, b))[0];
		const unavailable = supervisor && snapshot.blocked?.get(supervisor.id);
		const attempt = supervisor?.bakery?.recovery;
		if (supervisor && unavailable) {
			blockers.set(supervisor.id, unavailable);
		} else if (!supervisor || (attempt?.seen && attempt.reason === reason)) {
			for (const id of reached) blockers.set(id, `Human intervention required: ${reason}`);
		} else {
			blockers.delete(supervisor.id);
			candidates.push({ id: supervisor.id, recovery: reason });
		}
	}
	// Order nested handoffs outermost first, then ordinary tasks from the leaves up.
	const priority = new Set(tasks.filter(item => handoffs.has(item.id)).map(item => item.id));
	const height = new Map<string, number>();
	const handoffDepth = new Map<string, number>();
	for (const item of tasks) {
		let distance = 0, depth = 0;
		for (const parent of ancestors(snapshot, item)) {
			if (priority.has(parent)) depth++;
			distance++;
			height.set(parent, Math.max(height.get(parent) ?? 0, distance));
		}
		if (priority.has(item.id)) handoffDepth.set(item.id, depth);
	}
	const rank = (item: BacklogItem) => awakened.has(item.id) ? 0 : item.status === "in_progress" ? 1 : 2;
	tasks.sort((a, b) => {
		const left = handoffDepth.get(a.id), right = handoffDepth.get(b.id);
		if (left !== undefined || right !== undefined) return (left ?? Infinity) - (right ?? Infinity) || oldest(a, b);
		return (height.get(a.id) ?? 0) - (height.get(b.id) ?? 0) || rank(a) - rank(b) || oldest(a, b);
	});
	for (const { id } of tasks) candidates.push({ id });
	return { candidates: candidates.filter(({ id }) => !snapshot.blocked?.has(id)), inbox, fresh, blockers, missingPolicies, policyWarnings, deadlocks };
}
