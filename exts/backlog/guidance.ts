import { assertAvailable, type BacklogItem, type BacklogStore, formatItem, isItemId, timestamp } from "./store.ts";

export type GuidanceSource = { id: string; text: string };

async function ancestry(store: BacklogStore, id: string): Promise<BacklogItem[]> {
	const snapshot = await store.load();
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
	const items = await ancestry(store, id);
	return items.map(item => ({ id: item.id, text: item.guidance ?? "" }));
}

export async function saveGuidance(store: BacklogStore, expected: GuidanceSource[], text: string, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	const target = expected.at(-1);
	if (!target) throw new Error("missing guidance target");
	await store.withLock(async store => {
		const items = await ancestry(store, target.id);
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
