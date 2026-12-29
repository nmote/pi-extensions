import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { meta, open, schema, write } from "./db.ts";
import type { Alternative, Conflict, CostEntry, SyncReport } from "./history.ts";
import { parseItem, revisionOf, type BacklogItem, type ItemReference, type StoredItem } from "./item.ts";
import { addCharges, change, conflicts, decide, remember, transaction } from "./persistence.ts";
import { expandHome } from "./repo.ts";
import { flush, synchronize } from "./startup.ts";
import { migrateThreads } from "./threads.ts";
export * from "./item.ts";

export interface StoreSnapshot {
	items: Map<string, StoredItem>;
	errors: Map<string, string>;
	blocked?: Map<string, string>;
	conflicts?: Conflict[];
}

const ID_MENTION = /(?<![\p{L}\p{N}_])[0-9a-hjkmnp-tv-z]{6}(?![\p{L}\p{N}_])/gu;

export function backlogDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_BACKLOG_DIR ? resolve(expandHome(env.PI_BACKLOG_DIR)) : join(getAgentDir(), "backlog");
}

/** Existing items whose IDs appear in `texts`, in first-mention order. */
export async function referencedItems(texts: readonly string[], store = new BacklogStore(backlogDir())): Promise<ItemReference[]> {
	const ids = new Set(texts.flatMap(text => text.match(ID_MENTION) ?? []));
	if (ids.size === 0) return [];
	const { items } = await store.load(ids);
	return Array.from(ids).flatMap(id => {
		const stored = items.get(id);
		return stored ? [{ id, title: stored.item.title }] : [];
	});
}

export function assertAvailable(snapshot: StoreSnapshot, ...ids: string[]) {
	for (const id of ids) {
		const reason = snapshot.blocked?.get(id);
		if (reason) throw new Error(`${id}: ${reason}`);
	}
}

function affected(items: Map<string, StoredItem>, groups: Conflict[]) {
	const blocked = new Map<string, string>();
	const variants: BacklogItem[] = Array.from(items.values(), stored => stored.item);
	for (const group of groups) {
		for (const id of group.ids) {
			blocked.set(id, `Backlog conflict on ${group.ids.join(", ")}; review /backlog-conflicts`);
			for (const option of group.options) {
				const content = option.values[id]?.content;
				if (content) variants.push(parseItem(id, content));
			}
		}
	}
	// Descendants inherit guidance; dependents rely on prerequisite status.
	let changed = true;
	while (changed) {
		changed = false;
		for (const item of variants) {
			if (blocked.has(item.id)) continue;
			const source = [item.parent, ...item.dependsOn ?? []].find(id => id && blocked.has(id));
			if (source) {
				blocked.set(item.id, blocked.get(source)!);
				changed = true;
			}
		}
	}
	// Guard the targets of disputed edges on either branch, including items absent from the provisional graph.
	for (const group of groups) for (const id of group.ids) {
		const edges = group.options.map(option => {
			const content = option.values[id]?.content;
			const item = content && parseItem(id, content);
			return new Set(item ? [item.parent, ...item.dependsOn ?? []] : []);
		});
		for (const target of new Set(edges.flatMap(edge => [...edge]))) {
			if (target && !edges.every(edge => edge.has(target))) blocked.set(target, blocked.get(id)!);
		}
	}
	// Supervisors can consume child deliveries and questions, but siblings don't inherit a child's guidance.
	for (const item of variants) {
		const reason = blocked.get(item.id);
		if (!reason) continue;
		let parent = item.parent;
		const seen = new Set<string>();
		while (parent && !seen.has(parent) && items.get(parent)?.item.assignedTo === "bakery") {
			seen.add(parent);
			blocked.set(parent, reason);
			parent = items.get(parent)?.item.parent;
		}
		for (const point of item.bakery?.checkpoints ?? []) if (point.recipient !== "local") blocked.set(point.recipient, reason);
	}
	return blocked;
}

function snapshot(db: DatabaseSync, only?: ReadonlySet<string>): StoreSnapshot {
	const groups = conflicts(db);
	const items = new Map<string, StoredItem>();
	const query = "SELECT id,content FROM items WHERE content IS NOT NULL";
	const rows = only && !groups.length
		? db.prepare(`${query} AND id IN (SELECT value FROM json_each(?)) ORDER BY id`).all(JSON.stringify([...only]))
		: db.prepare(`${query} ORDER BY id`).all();
	for (const row of rows) {
		const id = String(row.id);
		const content = String(row.content);
		items.set(id, { item: parseItem(id, content), revision: revisionOf(content) });
	}
	const result: StoreSnapshot = { items, errors: new Map() };
	if (!only) migrateThreads(result);
	if (groups.length) {
		result.conflicts = groups;
		result.blocked = affected(items, groups);
		if (only) for (const id of items.keys()) if (!only.has(id)) items.delete(id);
	}
	return result;
}

export class BacklogStore {
	onWarning?: (message: string) => void;
	constructor(readonly dir: string, private readonly db?: DatabaseSync) {}

	private async connected<T>(fn: (db: DatabaseSync) => Promise<T>, sync = false) {
		const db = open(this.dir);
		try {
			await schema(this.dir, db);
			if (!sync && meta(db, "phase") !== "ready") await synchronize(this.dir, db);
			return await fn(db);
		} finally { db.close(); }
	}

	async sync(): Promise<SyncReport> {
		return this.connected(async db => ({ warnings: await synchronize(this.dir, db), conflicts: conflicts(db) }), true);
	}

	async load(only?: ReadonlySet<string>): Promise<StoreSnapshot> {
		if (this.db) return snapshot(this.db, only);
		return this.connected(async db => {
			db.exec("BEGIN");
			try { return snapshot(db, only); }
			finally { db.exec("ROLLBACK"); }
		});
	}

	async commit(writes: ReadonlyMap<string, string>, deletes: Iterable<string>, signal?: AbortSignal): Promise<void> {
		if (!this.db) return this.withLock(store => store.commit(writes, deletes, signal), signal);
		signal?.throwIfAborted();
		const values: Record<string, string | null> = Object.fromEntries(writes);
		for (const id of deletes) values[id] = null;
		if (conflicts(this.db).length) assertAvailable(snapshot(this.db), ...Object.keys(values));
		change(this.db, values);
	}

	async resolve(conflict: Conflict, option: Alternative): Promise<SyncReport> {
		return this.withLock(async locked => {
			decide(locked.db!, conflict, option);
			return { warnings: [], conflicts: conflicts(locked.db!) };
		});
	}

	async recordCharges(charges: CostEntry[]) {
		if (!charges.length) return;
		await this.withLock(async locked => {
			const db = locked.db!;
			const added = addCharges(db, charges);
			if (added.length) remember(db, { ...transaction(db), charges: added }, true);
		});
	}

	async readCosts(): Promise<Map<string, number>> {
		return this.connected(async db => new Map(db.prepare("SELECT item,sum(cost) AS total FROM charges GROUP BY item").all()
			.map(row => [String(row.item), Number(row.total)])));
	}

	async withLock<T>(fn: (locked: BacklogStore) => Promise<T>, signal?: AbortSignal): Promise<T> {
		if (this.db) return fn(this);
		return this.connected(async db => {
			const result = await write(db, () => fn(new BacklogStore(this.dir, db)), signal);
			try {
				if (db.prepare("SELECT 1 FROM history WHERE pending=1 LIMIT 1").get()) await flush(this.dir, db);
			} catch (error) {
				const warning = `Backlog saved locally; export pending: ${error}. Retry /backlog-sync.`;
				if (this.onWarning) this.onWarning(warning);
				else console.error(warning);
			}
			return result;
		});
	}
}
