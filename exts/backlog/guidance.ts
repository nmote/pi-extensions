import { assertAvailable, type BacklogItem, type BacklogStore, type StoreSnapshot, formatItem, isItemId, timestamp } from "./store.ts";

export type GuidanceSource = { id: string; text: string };

function ancestry(snapshot: StoreSnapshot, id: string): BacklogItem[] {
	const items: BacklogItem[] = [];
	const seen = new Set<string>();
	for (;;) {
		if (!isItemId(id)) throw new Error("invalid backlog item ID");
		if (seen.has(id)) throw new Error(`parent cycle involving backlog item ${id}`);
		seen.add(id);
		assertAvailable(snapshot, id);
		const item = snapshot.items.get(id)?.item;
		if (!item) throw new Error(`No backlog item ${id}`);
		items.push(item);
		if (!item.parent) return items.reverse();
		id = item.parent;
	}
}

export async function loadGuidance(store: BacklogStore, id: string): Promise<GuidanceSource[]> {
	return guidanceSources(await store.load(), id);
}

export function guidanceSources(snapshot: StoreSnapshot, id: string): GuidanceSource[] {
	return ancestry(snapshot, id).map(item => ({ id: item.id, text: item.guidance ?? "" }));
}

export async function saveGuidance(store: BacklogStore, expected: GuidanceSource[], text: string, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	const target = expected.at(-1);
	if (!target) throw new Error("missing guidance target");
	await store.withLock(async store => {
		const items = ancestry(await store.load(), target.id);
		signal.throwIfAborted();
		if (items.length !== expected.length || items.some((item, i) =>
			item.id !== expected[i].id || (item.guidance ?? "") !== expected[i].text)) {
			throw new Error("Guidance or ancestry changed; reopen the editor");
		}
		const item = items.at(-1)!;
		if (text) item.guidance = text;
		else delete item.guidance;
		item.updated = timestamp();
		await store.commit(new Map([[item.id, formatItem(item)]]), [], signal);
	}, signal);
}
