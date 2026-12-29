import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { USAGE_RECORDED, USAGE_START, type UsageOwner } from "../shared/background-usage.ts";
import { associatedItem, associationId, ASSOCIATION_ENTRY } from "./association.ts";
import { recordCosts, type Charge } from "./costs.ts";

// Pi's getSessionStats counts raw entries across all branches, not the projected context.
function track(session: ExtensionContext["sessionManager"], dir: string) {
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

	function flush(background?: string | null) {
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
		try {
			recordCosts(dir, id, pending);
			pending.length = 0;
		} catch {
			// Retry on the next flush. Accounting must not interrupt a session.
		}
	}

	return {
		flush,
		current(): UsageOwner | undefined {
			flush();
			return item ? { id: item, sessionId: id } : undefined;
		},
		recorded(owner?: UsageOwner) {
			flush(associationId(owner, id) ?? null);
		},
		turn() { flush(); turn = item ?? null; tools.clear(); },
		tool(call: string) { flush(); tools.set(call, item ?? null); },
		compact() { flush(); compaction = item ?? null; },
		compacted() { flush(); compaction = undefined; },
		tree() { flush(); tree = item ?? null; },
		warm() { flush(); warming = item ?? null; },
		stop() {
			flush();
			if (pending.length) flush();
		},
	};
}

export function trackCosts(pi: ExtensionAPI, dir: string) {
	let tracker: ReturnType<typeof track> | undefined;
	let timer: NodeJS.Timeout | undefined;
	const flush = () => tracker?.flush();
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
			tracker = track(session, dir);
			// Pi has no extension hook for arbitrary usage appends (e.g. cache warming).
			timer = setInterval(flush, 1000).unref();
		},
		stop() {
			clearInterval(timer);
			tracker?.stop();
		},
	};
}
