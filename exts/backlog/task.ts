import { createHash } from "node:crypto";
import { preview, takeUpdates } from "./threads.ts";
import { assertAvailable, type BacklogItem, type BacklogStore, formatItem, isItemId, type StoreSnapshot, timestamp } from "./store.ts";

export function workerId(): string | undefined {
	const id = process.env.BAKERY_ID;
	if (id === undefined) return;
	if (!isItemId(id)) throw new Error("Invalid Bakery worker ID");
	return id;
}

export function nonCode(title: string): boolean {
	return /^\[non-code\]\s+\S/i.test(title.trim());
}

export function descriptionKey(item: BacklogItem): string {
	return createHash("sha256").update(JSON.stringify([item.title, item.body])).digest("hex");
}

type Scope = "full" | "updates";

export function briefing(item: BacklogItem, snapshot: StoreSnapshot, scope: Scope = "full"): { text: string; receipt?: string } {
	const { messages, events } = preview(snapshot, item.id);
	if (scope === "full") {
		const description = descriptionKey(item);
		if (item.bakery?.reviewed !== description) {
			events.push(["description", description]);
			messages.unshift(`Current description of ${item.id}; reconcile any external edits:\n${item.title}\n${item.body}`.trimEnd());
		}
		const recovery = item.bakery?.recovery;
		if (recovery && !recovery.seen) {
			events.push(["recovery", recovery.reason]);
			messages.unshift(recovery.reason);
		}
	}
	if (!events.length) return { text: "" };
	const identity = [item.id, scope, events.map(event => JSON.stringify(event)).sort()];
	const receipt = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 32);
	return { text: messages.join("\n"), receipt };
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
