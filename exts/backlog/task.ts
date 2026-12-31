import { createHash } from "node:crypto";
import { handoffParent, preview, takeUpdates, type Update } from "./threads.ts";
import { assertAvailable, type BacklogItem, type BacklogStore, formatItem, isItemId, type StoreSnapshot, timestamp } from "./store.ts";

export function workerId(): string | undefined {
	const id = process.env.BAKERY_ID;
	if (id === undefined) return;
	if (!isItemId(id)) throw new Error("Invalid Bakery worker ID");
	return id;
}

export { nonCode } from "./threads.ts";

export function descriptionKey(item: BacklogItem): string {
	return createHash("sha256").update(JSON.stringify([item.title, item.body])).digest("hex");
}

type Scope = "full" | "updates";

function notices(item: BacklogItem): Update[] {
	const events: Update[] = [];
	const interrupted = item.bakery?.recovery;
	if (interrupted && !interrupted.seen) events.push({ identity: ["recovery", interrupted.reason], latest: "recovery",
		text: interrupted.reason, accept: () => { interrupted.seen = true; } });
	const revision = descriptionKey(item);
	if (item.bakery?.reviewed !== revision) events.push({ identity: ["description", revision], latest: "description",
		text: `Reconcile external edits before continuing:\n## ${item.title}\n${item.body}`, accept: data => { data.reviewed = revision; } });
	return events;
}

function digest(id: string, scope: Scope | "steer", events: Update[]) {
	const identity = [id, scope, events.map(event => JSON.stringify(event.identity)).sort()];
	return createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 32);
}

export function steering(item: BacklogItem, snapshot: StoreSnapshot) {
	return [...notices(item), ...preview(snapshot, item.id, true)].map(event => ({
		...event, receipt: digest(item.id, "steer", [event]),
	}));
}

export function briefing(item: BacklogItem, snapshot: StoreSnapshot, scope: Scope = "full") {
	const extra = scope === "full" ? notices(item) : [];
	const events = preview(snapshot, item.id);
	if (!events.length && !extra.length) return { text: "" };
	const receipt = digest(item.id, scope, [...extra, ...events]);
	const description = extra.find(e => e.latest === "description")?.text;
	const recovery = extra.find(e => e.latest === "recovery")?.text;
	const updates = events.map(event => event.text).join("\n\n");
	return { text: [recovery, description, updates].filter(Boolean).join("\n\n"), receipt, recovery, description, updates };
}

/** Only acknowledge a briefing Pi actually included in the conversation. */
export function acknowledge(item: BacklogItem, snapshot: StoreSnapshot, receipt: string | undefined, scope: Scope | "steer" = "full") {
	if (!receipt) return;
	if (scope === "steer") {
		const event = steering(item, snapshot).find(event => event.receipt === receipt);
		if (!event?.accept) return;
		const data = item.bakery ??= {};
		event.accept(data);
		// A reopened child can reach the same terminal status again without a new delivery.
		if (data.seenChildren) data.seenChildren = data.seenChildren.filter(({ id }) => {
			const child = snapshot.items.get(id)?.item;
			return child && (child.parent === item.id || handoffParent(snapshot, child) === item.id) &&
				(child.status === "done" || child.status === "dropped" || child.status === "in_review");
		});
		return;
	}
	if (receipt !== briefing(item, snapshot, scope).receipt) return;
	if (scope === "full") {
		(item.bakery ??= {}).reviewed = descriptionKey(item);
		if (item.bakery.recovery) item.bakery.recovery.seen = true;
	}
	takeUpdates(snapshot, item.id);
}

/** Apply a transition to the latest snapshot, never a caller's stale copy. */
export async function mutateTask<T>(store: BacklogStore, target: string | ((snapshot: StoreSnapshot) => string), fn: (item: BacklogItem, snapshot: StoreSnapshot) => T | Promise<T>,
	restoreAncestors?: (item: BacklogItem, now: string) => void): Promise<T> {
	return store.withLock(async store => {
		const snapshot = await store.load();
		const id = typeof target === "string" ? target : target(snapshot);
		assertAvailable(snapshot, id);
		const stored = snapshot.items.get(id);
		if (!stored) throw new Error(snapshot.errors.get(id) ?? `No backlog item ${id}`);
		const { item } = stored;
		const before = formatItem(item);
		const result = await fn(item, snapshot);
		const writes = new Map<string, string>();
		const now = timestamp();
		if (formatItem(item) !== before) {
			item.updated = now;
			writes.set(id, formatItem(item));
		}
		// A legacy supervisor may resume before the review hidden below a done child.
		if (restoreAncestors) for (const { item: review } of snapshot.items.values()) {
			const routed = review.status === "in_progress" && review.bakery?.handoffTo;
			if (review.status !== "in_review" && !routed) continue;
			const path = [review];
			for (let key = review.parent; key; ) {
				const parent = snapshot.items.get(key)?.item;
				if (!parent || parent.assignedTo !== "bakery" || parent.status === "dropped") break;
				path.push(parent);
				key = parent.parent;
			}
			if (!path.includes(item)) continue;
			for (const task of path) {
				if (task.status !== "done" && !(task === review && routed)) continue;
				assertAvailable(snapshot, task.id);
				restoreAncestors(task, now);
				writes.set(task.id, formatItem(task));
			}
		}
		if (writes.size) await store.commit(writes, []);
		return result;
	});
}
