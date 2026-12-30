import { createHash } from "node:crypto";
import { preview, takeUpdates } from "./threads.ts";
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

export function briefing(item: BacklogItem, snapshot: StoreSnapshot, scope: Scope = "full") {
	const { messages, events } = preview(snapshot, item.id);
	let description, recovery;
	if (scope === "full") {
		const revision = descriptionKey(item);
		if (item.bakery?.reviewed !== revision) {
			events.push(["description", revision]);
			description = `Reconcile external edits before continuing:\n## ${item.title}\n${item.body}`;
		}
		const interrupted = item.bakery?.recovery;
		if (interrupted && !interrupted.seen) {
			recovery = interrupted.reason;
			events.push(["recovery", recovery]);
		}
	}
	if (!events.length) return { text: "" };
	const identity = [item.id, scope, events.map(event => JSON.stringify(event)).sort()];
	const receipt = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 32);
	const updates = messages.join("\n\n");
	return { text: [recovery, description, updates].filter(Boolean).join("\n\n"), receipt, recovery, description, updates };
}

/** Only acknowledge a briefing Pi actually included in the conversation. */
export function acknowledge(item: BacklogItem, snapshot: StoreSnapshot, receipt: string | undefined, scope: Scope = "full") {
	if (!receipt || receipt !== briefing(item, snapshot, scope).receipt) return;
	if (scope === "full") {
		(item.bakery ??= {}).reviewed = descriptionKey(item);
		if (item.bakery.recovery) item.bakery.recovery.seen = true;
	}
	takeUpdates(snapshot, item.id);
}

/** Apply a single-item transition to the latest snapshot, never a caller's stale copy. */
export async function mutateTask<T>(store: BacklogStore, target: string | ((snapshot: StoreSnapshot) => string), fn: (item: BacklogItem, snapshot: StoreSnapshot) => T | Promise<T>): Promise<T> {
	return store.withLock(async store => {
		const snapshot = await store.load();
		const id = typeof target === "string" ? target : target(snapshot);
		assertAvailable(snapshot, id);
		const stored = snapshot.items.get(id);
		if (!stored) throw new Error(snapshot.errors.get(id) ?? `No backlog item ${id}`);
		const { item } = stored;
		const before = formatItem(item);
		const result = await fn(item, snapshot);
		if (formatItem(item) !== before) {
			item.updated = timestamp();
			await store.commit(new Map([[id, formatItem(item)]]), []);
		}
		return result;
	});
}
