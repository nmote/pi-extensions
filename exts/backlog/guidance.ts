import { readFile } from "node:fs/promises";
import { type BacklogItem, type BacklogStore, formatItem, isItemId, parseItem, timestamp } from "./store.ts";

export type GuidanceSource = { id: string; text: string };

async function ancestry(store: BacklogStore, id: string): Promise<BacklogItem[]> {
	const items: BacklogItem[] = [];
	const seen = new Set<string>();
	for (;;) {
		if (!isItemId(id)) throw new Error("invalid backlog item ID");
		if (seen.has(id)) throw new Error(`parent cycle involving backlog item ${id}`);
		seen.add(id);
		const item = parseItem(id, await readFile(store.itemPath(id), "utf8"));
		items.push(item);
		if (!item.parent) return items.reverse();
		id = item.parent;
	}
}

export async function loadGuidance(store: BacklogStore, id: string): Promise<GuidanceSource[]> {
	const items = await store.withLock(() => ancestry(store, id));
	return items.map(item => ({ id: item.id, text: item.guidance ?? "" }));
}

export async function saveGuidance(store: BacklogStore, expected: GuidanceSource[], text: string, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	const target = expected.at(-1);
	if (!target) throw new Error("missing guidance target");
	await store.withLock(async () => {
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
