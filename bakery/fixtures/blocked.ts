import { BacklogStore } from "../../exts/backlog/store.ts";

/** Inject synthetic conflict state at the store boundary for consumer tests. */
export function injectBlocked(blocked: Map<string, string>): () => void {
	const original = BacklogStore.prototype.load;
	BacklogStore.prototype.load = async function (only?: ReadonlySet<string>) {
		const snapshot = await original.call(this, only);
		return { ...snapshot, blocked: new Map([...snapshot.blocked ?? [], ...blocked]) };
	};
	return () => { BacklogStore.prototype.load = original; };
}
