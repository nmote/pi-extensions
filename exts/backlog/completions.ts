import { backlogDir, BacklogStore, type BacklogItem } from "./store.ts";

export async function backlogItems(store = new BacklogStore(backlogDir())) {
	try {
		const { items } = await store.load();
		return Array.from(items.values(), ({ item }) => item);
	} catch { return []; }
}

export function itemChoices(items: BacklogItem[], prefix = ""): [string, string][] {
	return items.map(item => [prefix + item.id, item.title]);
}
