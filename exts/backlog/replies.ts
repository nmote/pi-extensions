import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ReplyRequest } from "./operations.ts";
import type { BacklogStore } from "./store.ts";

export function watchReplies(pi: ExtensionAPI, store: BacklogStore, sessionId: string) {
	const pending = new Map<string, ReplyRequest>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let closed = false;

	function publish() {
		const rows = new Map<string, string>();
		for (const { id, title, threadId } of pending.values()) {
			rows.set(threadId, `Bakery · ${id} · Waiting for reply · ${title.replace(/\s+/g, " ")}`);
		}
		pi.events.emit("backlog:waiting", [...rows.values()]);
	}

	function schedule() {
		if (pending.size) timer = setTimeout(poll, 3000).unref();
	}

	async function poll() {
		const batch = [...pending];
		try {
			const snapshot = await store.load(new Set(batch.map(([, request]) => request.id)));
			if (closed) return;
			const before = pending.size;
			for (const [key, request] of batch) {
				const { id, threadId, messageId } = request;
				if (snapshot.errors.has(id)) continue;
				const item = snapshot.items.get(id)?.item;
				const thread = item?.bakery?.threads?.find(t => t.id === threadId && t.participants?.[1] === `session:${sessionId}`);
				const start = thread?.messages.findIndex(m => m.id === messageId) ?? -1;
				if (thread && start >= 0) {
					const reply = thread.messages.find((m, i) => i > start && m.author === id && m.action === "message");
					if (!reply && !thread.closed && item?.assignedTo === "bakery" && (item.status === "open" || item.status === "in_progress")) continue;
					if (reply) {
						pi.sendMessage({
							customType: "bakery-reply", display: true,
							content: `Bakery reply · ${id} · threadId: ${threadId}\n${reply.text}`,
						}, { triggerTurn: true, deliverAs: "steer" });
					}
				}
				pending.delete(key);
			}
			if (pending.size !== before) publish();
		} catch (error) {
			console.error("Backlog reply check failed:", error);
		} finally {
			schedule();
		}
	}

	return {
		add(request: ReplyRequest) {
			if (closed) return;
			// A worker reply between sends starts a distinct wait, even before the next poll.
			const key = `${request.threadId}:${request.previousReply ?? ""}`;
			if (pending.has(key)) return;
			pending.set(key, request);
			if (pending.size === 1) schedule();
			publish();
		},
		close() {
			closed = true;
			clearTimeout(timer);
			if (!pending.size) return;
			pending.clear();
			publish();
		},
	};
}
