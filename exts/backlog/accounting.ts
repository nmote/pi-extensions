import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { USAGE_RECORDED, USAGE_START, type UsageOwner } from "../shared/background-usage.ts";
import { associatedItem, associationId, ASSOCIATION_ENTRY } from "./association.ts";
import { recordCosts, type Charge, type CostStore } from "./costs.ts";

// Pi's getSessionStats counts raw entries across all branches, not the projected context.
function track(session: ExtensionContext["sessionManager"], store: CostStore) {
	const id = session.getSessionId();
	let cursor = session.getEntries().length;
	let item = associatedItem(session);
	// null means explicitly unassociated at dispatch; undefined means no start hook.
	let turn: string | null | undefined;
	let compaction: string | null | undefined;
	let tree: string | null | undefined;
	let warming: string | null | undefined;
	const tools = new Map<string, string | null>();
	const pending: Charge[] = [];
	let writing: Promise<void> | undefined;
	let stopping: Promise<void> | undefined;

	function drain(): Promise<void> {
		if (writing) return writing;
		if (!pending.length) return Promise.resolve();
		writing = (async () => {
			while (pending.length) {
				const batch = pending.slice();
				try {
					await recordCosts(store, id, batch);
					pending.splice(0, batch.length);
				} catch (error) {
					// Accounting must not interrupt a session; the next flush retries pending charges.
					console.error(`Backlog cost flush failed for session ${id}: ${error instanceof Error ? error.message : String(error)}`);
					break;
				}
			}
		})().finally(() => { writing = undefined; });
		return writing;
	}

	function flush(background?: string | null): Promise<void> {
		const entries = session.getEntries();
		for (; cursor < entries.length; cursor++) {
			const entry = entries[cursor];
			let owner: string | null | undefined;
			let cost: number | undefined;
			if (entry.type === "custom" && entry.customType === ASSOCIATION_ENTRY) {
				item = associationId(entry.data, id);
			} else if (entry.type === "usage") {
				if (cursor === entries.length - 1 && background !== undefined) owner = background;
				else if (entry.kind === "compaction") owner = compaction;
				else if (entry.kind === "cache_warm") {
					owner = warming;
					warming = undefined;
				}
				cost = entry.usage.cost.total;
			} else if (entry.type === "compaction" || entry.type === "branch_summary") {
				owner = entry.type === "compaction" ? compaction : tree;
				cost = entry.usage?.cost.total;
			} else if (entry.type === "message") {
				const message = entry.message;
				if (message.role === "assistant") {
					owner = turn;
					cost = message.usage.cost.total;
				} else if (message.role === "toolResult") {
					owner = tools.get(message.toolCallId);
					tools.delete(message.toolCallId);
					cost = message.usage?.cost.total;
				}
			}
			if (owner === undefined) owner = item;
			if (owner && cost !== undefined && Number.isFinite(cost)) pending.push({ entry: entry.id, item: owner, cost });
		}
		return drain();
	}

	return {
		flush,
		current(): UsageOwner | undefined {
			void flush();
			return item ? { id: item, sessionId: id } : undefined;
		},
		recorded(owner?: UsageOwner) {
			void flush(associationId(owner, id) ?? null);
		},
		turn() { void flush(); turn = item ?? null; tools.clear(); },
		tool(call: string) { void flush(); tools.set(call, item ?? null); },
		compact() { void flush(); compaction = item ?? null; },
		compacted() { void flush(); compaction = undefined; },
		tree() { void flush(); tree = item ?? null; },
		warm() { void flush(); warming = item ?? null; },
		stop() {
			return stopping ??= (async () => {
				await flush();
				if (pending.length) await flush();
			})();
		},
	};
}

export function trackCosts(pi: ExtensionAPI, store: CostStore) {
	let tracker: ReturnType<typeof track> | undefined;
	let timer: NodeJS.Timeout | undefined;
	const flush = () => { void tracker?.flush(); };
	pi.on("turn_start", () => tracker?.turn());
	pi.on("tool_execution_start", event => tracker?.tool(event.toolCallId));
	pi.on("turn_end", flush);
	pi.on("agent_settled", flush);
	pi.on("session_before_compact", () => tracker?.compact());
	pi.on("session_compact", () => tracker?.compacted());
	pi.on("session_compact_failed", () => tracker?.compacted());
	pi.on("cache_warming_decision", () => tracker?.warm());
	pi.on("session_before_tree", () => tracker?.tree());
	pi.on("session_tree", flush);
	pi.events.on(USAGE_START, callback => {
		if (typeof callback === "function") callback(tracker?.current());
	});
	pi.events.on(USAGE_RECORDED, owner => tracker?.recorded(owner as UsageOwner | undefined));
	return {
		start(session: ExtensionContext["sessionManager"]) {
			clearInterval(timer);
			tracker = track(session, store);
			// Pi has no extension hook for arbitrary usage appends (e.g. cache warming).
			timer = setInterval(flush, 1000).unref();
		},
		flush() {
			return tracker?.flush() ?? Promise.resolve();
		},
		async stop() {
			clearInterval(timer);
			timer = undefined;
			await tracker?.stop();
		},
	};
}
