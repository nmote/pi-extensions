import { createHash } from "node:crypto";
import { type BacklogItem, type BacklogStore, formatItem, isItemId, type StoreSnapshot, timestamp } from "./store.ts";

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

/** Apply a single-item transition to the latest snapshot, never a caller's stale copy. */
export async function mutateTask<T>(store: BacklogStore, id: string, fn: (item: BacklogItem, snapshot: StoreSnapshot) => T): Promise<T> {
	return store.withLock(async () => {
		const snapshot = await store.load();
		const stored = snapshot.items.get(id);
		if (!stored) throw new Error(snapshot.errors.get(id) ?? `No backlog item ${id}`);
		const { item } = stored;
		const before = formatItem(item);
		const result = fn(item, snapshot);
		if (formatItem(item) !== before) {
			item.updated = timestamp();
			await store.commit(new Map([[id, formatItem(item)]]), []);
		}
		return result;
	});
}
