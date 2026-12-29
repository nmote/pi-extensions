import { assertAvailable, type BacklogStore } from "../backlog/store.ts";

/** Check the latest committed state before acting on an earlier scheduler snapshot. */
export async function assertStoreAvailable(store: BacklogStore, id: string, signal?: AbortSignal) {
	signal?.throwIfAborted();
	const snapshot = await store.load(new Set([id]));
	signal?.throwIfAborted();
	assertAvailable(snapshot, id);
}
