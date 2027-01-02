import { randomUUID } from "node:crypto";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { supervisionSchema } from "./pr-state.ts";
import { validatePullRequests } from "./pull-requests.ts";
import type { BacklogItem, StoreSnapshot } from "./store.ts";

const strict = { additionalProperties: false };
const text = Type.String({ pattern: "\\S" });
const session = Type.String({ pattern: "^[a-zA-Z0-9_][a-zA-Z0-9_-]*$" });
const ref = Type.String({ pattern: "^[^-\\s][^\\s\\x00-\\x1f]*$" });
const count = Type.Integer({ minimum: 0 });
const legacyUntil = Type.Enum(["question_answered", "child_completed"]);
const wakeKind = Type.Enum(["answer", "handoff", "question", "pr", "exhausted"]);
const threadKind = Type.Enum(["question", "guidance_change"]);
const threadSchema = Type.Object({
	id: text, kind: threadKind,
	inbox: Type.Optional(Type.Boolean()),
	participants: Type.Optional(Type.Tuple([text, text])),
	closed: Type.Optional(text), closedBy: Type.Optional(text),
	messages: Type.Array(Type.Object({
		author: text, text: Type.String(), at: text, action: Type.Enum(["ask", "answer", "escalate", "message"]),
		needsReply: Type.Optional(Type.Boolean()), id: Type.Optional(text),
	}, strict), { minItems: 1 }),
}, strict);
export const pullRequestSchema = Type.Object({ repository: text, number: Type.Integer({ minimum: 1 }), url: text }, strict);
export type PullRequest = Static<typeof pullRequestSchema>;
const bakerySchema = Type.Object({
	policy: Type.Optional(Type.Object({
		mode: Type.Enum(["supervised", "autonomous"]), source: Type.Enum(["override", "repository", "default"]),
	}, strict)),
	supervision: Type.Optional(Type.Array(supervisionSchema)),
	pullRequests: Type.Optional(Type.Array(pullRequestSchema)),
	followUp: Type.Optional(Type.Boolean()),
	handoffTo: Type.Optional(Type.String({ pattern: "^[0-9a-hjkmnp-tv-z]{6}$" })),
	pausedAt: Type.Optional(Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z$" })),
	sessions: Type.Optional(Type.Array(session)),
	start: Type.Optional(Type.String({ pattern: "^(default|[a-f0-9]{40}|[a-f0-9]{64})$" })),
	base: Type.Optional(ref), branch: Type.Optional(ref),
	landing: Type.Optional(Type.Object({
		target: ref, tip: ref, commit: ref, checkpoint: Type.Optional(Type.Boolean()), deliver: Type.Optional(Type.Boolean()),
		evidence: Type.Optional(Type.Object({
			summary: text, validation: text, integration: text, integrated: Type.Optional(Type.Array(ref)),
		}, strict)),
	}, strict)),
	rebaseHandoffs: Type.Optional(Type.Array(ref)),
	integrations: Type.Optional(Type.Array(Type.Object({ child: text, commit: ref, into: ref }, strict))),
	reviewed: Type.Optional(text),
	threads: Type.Optional(Type.Array(threadSchema)),
	wait: Type.Optional(Type.Object({
		reason: text, review: Type.Optional(Type.Boolean()), until: Type.Optional(legacyUntil), ready: Type.Optional(Type.Union([wakeKind, Type.Boolean()])),
	}, strict)),
	recovery: Type.Optional(Type.Object({ reason: text, seen: Type.Boolean() }, strict)),
	seenQuestions: Type.Optional(Type.Array(Type.Object({ origin: text, thread: text, version: count, head: Type.Optional(text) }, strict))),
	seenAnswers: Type.Optional(Type.Array(Type.Object({ thread: text, version: count }, strict))),
	seenChildren: Type.Optional(Type.Array(Type.Object({
		id: text, status: Type.Enum(["in_review", "done", "dropped"]), deliveries: count, completions: Type.Optional(count),
	}, strict))),
	seenCheckpoints: Type.Optional(Type.Array(Type.Object({ id: text, count }, strict))),
	checkpoints: Type.Optional(Type.Array(Type.Object({
		summary: text, validation: text, integration: text, repo: text, branch: ref, commit: ref, at: text,
		pullRequests: Type.Optional(Type.Array(pullRequestSchema)),
		recipient: Type.String({ pattern: "^(local|pr|[0-9a-hjkmnp-tv-z]{6})$" }), accepted: Type.Optional(ref),
	}, strict))),
	completions: Type.Optional(Type.Array(Type.Object({ at: text, summary: text, validation: text, integration: text }, strict))),
	deliveries: Type.Optional(Type.Array(Type.Object({
		summary: text, validation: text, integration: Type.Optional(Type.String()), branch: Type.Optional(ref),
		commit: Type.Optional(ref), repo: text, at: text, cleanup: Type.Optional(text),
		pullRequests: Type.Optional(Type.Array(pullRequestSchema)),
	}, strict))),
}, strict);

type WakeKind = Static<typeof wakeKind>;
export type ThreadKind = Static<typeof threadKind>;
export type Thread = Static<typeof threadSchema>;
export type BakeryData = Static<typeof bakerySchema>;

export interface Pending {
	origin: string;
	thread: Thread;
	recipient: string;
}

export function parseBakery(origin: string, raw: unknown): BakeryData {
	const invalid = new Error("invalid bakery metadata");
	if (typeof raw !== "string") throw invalid;
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		throw invalid;
	}
	if (!Value.Check(bakerySchema, data)) throw invalid;
	validatePullRequests(data);
	const threads = new Map<string, Thread>();
	for (const thread of data.threads ?? []) {
		if (threads.has(thread.id)) throw invalid;
		threads.set(thread.id, thread);
		const pair = thread.participants;
		if (pair && (thread.inbox || thread.kind !== "question" || pair[0] !== origin || pair[1] === origin)) throw invalid;
		if (thread.closedBy && !pair?.includes(thread.closedBy)) throw invalid;
		let outstanding = false, chat = false;
		for (const { action, author, text, needsReply, id } of thread.messages) {
			if (action !== "escalate" && !text.trim()) throw invalid;
			if (action === "message") {
				if (!pair?.includes(author) || !id || (needsReply && author === origin && pair[1].startsWith("session:"))) throw invalid;
				chat = true;
				continue;
			}
			if (chat || needsReply !== undefined || id) throw invalid;
			if (action === "ask") {
				if (outstanding || author !== origin) throw invalid;
			} else {
				if (!outstanding || author === origin) throw invalid;
				if (thread.kind === "guidance_change" && (author !== "human" || action !== "answer")) throw invalid;
				if (action === "escalate" && (author === "human" || author.startsWith("session:"))) throw invalid;
			}
			outstanding = action !== "answer";
		}
	}
	for (const { thread, version } of data.seenAnswers ?? []) {
		if (threads.get(thread)?.messages[version - 1]?.action !== "answer") throw invalid;
	}
	return data;
}

function itemFor(snapshot: StoreSnapshot, id: string): BacklogItem {
	const item = snapshot.items.get(id)?.item;
	if (!item) throw new Error(`backlog item not found: ${id}`);
	return item;
}

function active(item: BacklogItem): boolean {
	return item.status === "open" || item.status === "in_progress" || item.status === "in_review";
}

function legacyRecipient(snapshot: StoreSnapshot, origin: BacklogItem, thread: Thread): string {
	// Only escalations since the latest ask apply, and only on the current path.
	const forwarded = new Set<string>();
	for (let i = thread.messages.length - 1; thread.messages[i]?.action === "escalate"; i--) {
		forwarded.add(thread.messages[i].author);
	}
	let parent = origin.parent;
	while (parent) {
		const supervisor = snapshot.items.get(parent)?.item;
		if (supervisor?.assignedTo !== "bakery") break;
		if (!forwarded.delete(parent)) return parent;
		parent = supervisor.parent;
	}
	return "human";
}

export function messageable(item?: BacklogItem) {
	return !!item && active(item) && item.assignedTo === "bakery";
}

/** Follow only uninterrupted same-home Bakery edges, never repository labels beyond the home. */
export function handoffRoot(snapshot: StoreSnapshot, child: BacklogItem, replacement?: BacklogItem) {
	const seen = new Set<string>();
	let current = replacement?.id === child.id ? replacement : child;
	if (current.assignedTo !== "bakery") return;
	while (current.parent) {
		if (seen.has(current.id)) return;
		seen.add(current.id);
		const parent = replacement?.id === current.parent ? replacement : snapshot.items.get(current.parent)?.item;
		if (!parent) return;
		if (parent.assignedTo !== "bakery" || parent.repos[0] !== current.repos[0]) break;
		current = parent;
	}
	if (current.id !== child.id) return current.id;
}

export function handoffParent(snapshot: StoreSnapshot, child: BacklogItem) {
	const root = child.bakery?.handoffTo;
	return root && handoffRoot(snapshot, child) === root ? root : child.parent;
}

/** Caller checks live PR authority and sends the steering message in the same locked mutation. */
export function reopenHandoff(snapshot: StoreSnapshot, root: string, child: BacklogItem) {
	const data = child.bakery;
	const result = data?.deliveries?.at(-1);
	if (child.status !== "done" || handoffRoot(snapshot, child) !== root || !data || data.pullRequests?.length ||
		!result?.commit || result.repo !== child.repos[0] || result.branch !== `bakery-${child.id}` || result.pullRequests?.length) {
		throw new Error("Expected a completed same-home Bakery handoff owned by this PR root");
	}
	child.status = "in_review";
	data.followUp = true;
	data.handoffTo = root;
}

/** Project old routes only with the complete tree. Preserve Inbox decisions, including escalated ones.
 * Supervisors relay outstanding worker escalations afresh along direct edges. */
export function migrateThreads(snapshot: StoreSnapshot) {
	for (const { item } of snapshot.items.values()) {
		for (const thread of item.bakery?.threads ?? []) {
			if (thread.closed || thread.inbox || thread.kind === "guidance_change") continue;
			if (!thread.participants) {
				const last = thread.messages.at(-1)!;
				const target = last.action === "answer" ? last.author : legacyRecipient(snapshot, item, thread);
				if (target === "human" || target.startsWith("session:")) {
					thread.inbox = true;
					continue;
				}
				thread.participants = [item.id, last.action === "answer" ? target : item.parent!];
				if (last.action === "answer" && item.parent !== target) {
					thread.closed = "Historical reply outside the current parent relationship";
					continue;
				}
			}
			const peer = thread.participants[1];
			if (item.status === "done" && !request(thread, item.id)) continue;
			if (!messageable(item)) thread.closedBy = item.id;
			else if (!peer.startsWith("session:") && (handoffParent(snapshot, item) !== peer || !messageable(snapshot.items.get(peer)?.item))) thread.closedBy = peer;
			if (thread.closedBy) thread.closed = `${thread.closedBy} is no longer an active Bakery counterpart`;
		}
	}
}

export function conversations(snapshot: StoreSnapshot, id: string): Thread[] {
	const result: Thread[] = [];
	for (const { item } of snapshot.items.values()) {
		for (const thread of item.bakery?.threads ?? []) if (thread.participants?.includes(id)) result.push(thread);
	}
	return result;
}

export function closeConversations(snapshot: StoreSnapshot, id: string, reason: string, peer?: string): BacklogItem[] {
	const changed = new Set<BacklogItem>();
	for (const thread of conversations(snapshot, id)) {
		if (thread.closed || (peer && !thread.participants!.includes(peer))) continue;
		thread.closed = reason;
		thread.closedBy = id;
		changed.add(itemFor(snapshot, thread.participants![0]));
	}
	return [...changed];
}

export function messageOwner(snapshot: StoreSnapshot, from: string, to: string): string {
	if (from === to) throw new Error("expected a different participant");
	const sender = from.startsWith("session:") ? undefined : itemFor(snapshot, from);
	const recipient = to.startsWith("session:") ? undefined : itemFor(snapshot, to);
	if ((sender && !messageable(sender)) || (recipient && !messageable(recipient))) throw new Error("expected an active Bakery worker");
	if (recipient && (!sender || handoffParent(snapshot, recipient) === from)) return to;
	if (sender && (!recipient || handoffParent(snapshot, sender) === to)) return from;
	throw new Error("message requires a direct Bakery parent or child");
}

export function sendMessage(snapshot: StoreSnapshot, from: string, to: string, text: string, threadId?: string, needsReply = false): Thread {
	if (!text.trim()) throw new Error("expected a non-empty message");
	const owner = itemFor(snapshot, messageOwner(snapshot, from, to));
	const peer = owner.id === from ? to : from;
	if (to.startsWith("session:") && (needsReply || !threadId)) throw new Error("workers can only reply to interactive sessions and cannot require a reply");
	let thread: Thread;
	if (threadId !== undefined) {
		const existing = owner.bakery?.threads?.find(t => t.id === threadId);
		if (!existing || existing.closed || existing.participants?.[1] !== peer) throw new Error("no matching open thread for these participants");
		thread = existing;
	} else {
		thread = { id: randomUUID(), kind: "question", participants: [owner.id, peer], messages: [] };
		((owner.bakery ??= {}).threads ??= []).push(thread);
	}
	thread.messages.push({ id: randomUUID(), author: from, action: "message", text, needsReply, at: new Date().toISOString() });
	return thread;
}

function request(thread: Thread, owner: string): Pending | undefined {
	if (thread.closed) return;
	const pair = thread.participants;
	const last = thread.messages.at(-1)!;
	if (!pair) return last.action === "answer" ? undefined : { origin: owner, thread, recipient: "human" };
	// Only the final uninterrupted run of sends can still require a reply.
	for (let i = thread.messages.length - 1; i >= 0; i--) {
		const message = thread.messages[i];
		if (message.action !== "message") {
			if (message.action !== "answer" && (last.action !== "message" || last.author === owner)) return { origin: owner, thread, recipient: pair[1] };
			break;
		}
		if (message.author !== last.author) break;
		if (message.needsReply) return { origin: last.author, thread, recipient: pair[0] === last.author ? pair[1] : pair[0] };
	}
}

export function pending(snapshot: StoreSnapshot): Pending[] {
	const result: Pending[] = [];
	for (const { item } of snapshot.items.values()) {
		if (!active(item)) continue;
		for (const thread of item.bakery?.threads ?? []) {
			const entry = request(thread, item.id);
			if (entry) result.push(entry);
		}
	}
	return result;
}

export function ask(item: BacklogItem, text: string, kind: ThreadKind, threadId?: string): Thread {
	if (!text.trim() || !Value.Check(threadKind, kind)) throw new Error("expected a question and valid thread kind");
	let thread: Thread;
	if (threadId !== undefined) {
		const existing = item.bakery?.threads?.find((t) => t.id === threadId);
		if (!existing || existing.participants || existing.closed || existing.kind !== kind) throw new Error("no matching thread for follow-up");
		if (existing.messages.at(-1)?.action !== "answer") throw new Error("question still awaiting an answer");
		thread = existing;
	} else {
		thread = { id: randomUUID(), kind, inbox: true, messages: [] };
		((item.bakery ??= {}).threads ??= []).push(thread);
	}
	thread.messages.push({ author: item.id, text, at: new Date().toISOString(), action: "ask" });
	return thread;
}

export function respond(
	snapshot: StoreSnapshot, origin: string, threadId: string, version: number,
	author: string, action: "answer", text: string,
): void {
	const item = itemFor(snapshot, origin);
	const thread = item.bakery?.threads?.find((t) => t.id === threadId);
	if (!active(item) || !thread || thread.participants || thread.closed || thread.messages.length !== version || thread.messages.at(-1)?.action === "answer") {
		throw new Error("stale or missing question; reread the thread");
	}
	if (thread.kind === "guidance_change" && author !== "human") throw new Error("only a human can answer guidance requests");
	if (author !== "human" && !/^session:.+$/.test(author)) throw new Error("only a human or interactive session can answer");
	if (action !== "answer" || !text.trim()) throw new Error("expected a non-empty answer");
	thread.messages.push({ author, action, text, at: new Date().toISOString() });
}

export function acceptedAt(snapshot: StoreSnapshot, child: string, point: NonNullable<BakeryData["checkpoints"]>[number]) {
	return point.accepted ?? snapshot.items.get(point.recipient)?.item.bakery?.integrations?.find(r => r.child === child && r.commit === point.commit)?.into;
}

export function unseenCheckpoints(parent: BacklogItem, child: BacklogItem) {
	const seen = parent.bakery?.seenCheckpoints?.find(entry => entry.id === child.id)?.count ?? 0;
	return child.bakery?.checkpoints?.slice(seen).flatMap((checkpoint, offset) =>
		checkpoint.recipient === parent.id ? [{ checkpoint, index: seen + offset }] : []) ?? [];
}

function cursor(item: BacklogItem, thread: Thread) {
	const [owner, peer] = thread.participants!;
	const origin = item.id === owner ? peer : owner;
	if (thread.closedBy === origin) return { origin, thread: thread.id, version: thread.messages.length, head: `closed:${thread.closed}` };
	for (let i = thread.messages.length - 1; i >= 0; i--) {
		const message = thread.messages[i];
		if (message.action !== "message") {
			if (message.action === "answer" || item.id === owner) return;
			return { origin, thread: thread.id, version: i + 1 };
		}
		if (message.author === origin) return { origin, thread: thread.id, version: i + 1, head: message.id };
	}
}

export function unread(item: BacklogItem, thread: Thread) {
	const latest = cursor(item, thread);
	return !!latest && !item.bakery?.seenQuestions?.some(seen => seen.origin === latest.origin && seen.thread === latest.thread && seen.version === latest.version && seen.head === latest.head);
}

export function freshRecipients(snapshot: StoreSnapshot) {
	const fresh = new Set<string>();
	for (const { item } of snapshot.items.values()) {
		for (const thread of item.bakery?.threads ?? []) {
			for (const recipient of thread.participants ?? []) {
				const target = snapshot.items.get(recipient)?.item;
				if (!target || !unread(target, thread)) continue;
				if (target.status === "in_review" && !target.bakery?.followUp) {
					// A peer can finish after sending steering. Only the closure itself is passive.
					const open = thread.closedBy ? { ...thread, closedBy: undefined } : thread;
					const latest = cursor(target, open);
					if (!latest || thread.messages[latest.version - 1].action !== "message" || !unread(target, open)) continue;
				}
				fresh.add(recipient);
			}
		}
	}
	return fresh;
}

function incoming({ thread, origin, recipient }: Pending, item?: BacklogItem) {
	const { messages } = thread;
	const owed = request(thread, thread.participants![0])?.recipient === recipient;
	const state = thread.closed ? `Closed: ${thread.closed}` : owed ? "Reply required" : "No reply required";
	const cursors = item?.bakery?.seenQuestions?.filter(s => s.thread === thread.id && s.origin === origin) ?? [];
	const seen = cursors[0];
	const head = seen && messages[seen.version - 1];
	const ambiguous = messages.some(m => m.action !== "message") || cursors.length > 1 ||
		(seen && (!head || head.author !== origin || !head.id || head.id !== seen.head));
	const boundary = item ? seen?.version ?? 0 : messages.length;
	let start = ambiguous ? 0 : boundary;
	// Include the outstanding request even when only a follow-up is unread.
	if (owed) {
		for (let i = messages.length - 1; i >= 0 && messages[i].author === origin; i--) {
			if (i < start && messages[i].needsReply) start = i;
		}
	}
	const lines = [`Message from ${origin} · thread ${thread.id} · ${state}`];
	if (!item) lines.push("Deferred request:");
	else if (ambiguous) lines.push("Full thread (may include earlier messages):");
	let asked = false, answer = false;
	for (let i = start; i < messages.length; i++) {
		const m = messages[i];
		if (m.author === recipient && (m.needsReply || m.action === "ask")) asked = true;
		if (asked && m.author === origin && i >= boundary) answer = true;
		const label = !item || ambiguous ? m.author : i >= boundary && m.author === origin ? "Unread" : `Context from ${m.author}`;
		lines.push(`${label}${m.needsReply || m.action === "ask" ? " (request)" : ""}: ${m.text}`);
	}
	if (owed) lines.push(`Decide or escalate. When ready, reply with message to ${origin} in this thread.`);
	return { text: lines.join("\n"), priority: owed || answer };
}

export function messageText(entry: Pending) {
	return incoming(entry).text;
}

export function nonCode(title: string): boolean {
	return /^\[non-code\]\s+\S/i.test(title.trim());
}

type Checkpoint = NonNullable<BakeryData["checkpoints"]>[number];
type Delivery = NonNullable<BakeryData["deliveries"]>[number];

function handoff(parent: BacklogItem, child: BacklogItem, result: Checkpoint | Delivery) {
	const { repo, branch, commit, summary } = result;
	const section = "recipient" in result ? "checkpoints" : "deliveries";
	const lines = [`Repository: ${repo}`];
	if (branch) lines.push(`Branch: ${branch}`);
	if (commit) lines.push(`Commit: ${commit}`);
	lines.push(`Summary: ${summary}`, `Full report: backlog {action: "read", id: "${child.id}", section: "${section}"}`);
	if ("cleanup" in result && result.cleanup) lines.push(`Cleanup: ${result.cleanup}`);
	const prior = parent.bakery?.integrations?.filter(r => r.child === child.id) ?? [];
	const accepted = ("recipient" in result && result.accepted) || prior.find(r => r.commit === commit)?.into;
	const eligible = (!child.bakery?.handoffTo || child.bakery.handoffTo === parent.id) && !nonCode(parent.title) && child.repos[0] === parent.repos[0] && repo === parent.repos[0] &&
		commit && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) && ("recipient" in result ? result.recipient === parent.id : branch === `bakery-${child.id}`);
	if (accepted) lines.push(`Already integrated into ${accepted}. Verify; do not replay.`);
	else if (!eligible) lines.push("Verify the outcome independently; do not integrate this handoff.");
	else {
		const last = prior.at(-1);
		if (last) lines.push(`Prior integration: ${last.commit} into ${last.into}.`);
		lines.push("Check prior integrations in backlog section checkpoints. Use the commit ID, not a branch tip. Merge intact ancestry; after rewrites compare ranges and apply only the remaining delta. Validate the combined result and report rewritten child IDs in integrated.");
	}
	return lines.join("\n");
}

export interface Update {
	identity: (string | number | undefined)[];
	text: string;
	// Only the first outstanding position on each cursor may advance it.
	accept?: (data: BakeryData) => void;
	latest?: string;
}

type Position = NonNullable<BakeryData["seenQuestions"]>[number];

function incomingEvents(item: BacklogItem, thread: Thread, latest: Position): Update[] {
	const { origin, thread: id } = latest;
	const seen = item.bakery?.seenQuestions?.filter(s => s.thread === id && s.origin === origin) ?? [];
	const previous = seen[0];
	const head = previous && thread.messages[previous.version - 1];
	const events: Update[] = [];
	function add(position: Position, text: string, identity: Update["identity"] = ["incoming", origin, id, position.version, position.head]) {
		events.push({ identity, text,
			accept: events.length ? undefined : data => {
				data.seenQuestions = [...(data.seenQuestions ?? []).filter(s => s.thread !== id || s.origin !== origin), position];
			} });
	}
	// Only ambiguous history needs a full replay. A migrated thread may have new, individually identified sends.
	if (seen.length > 1 || (previous && (!head || head.author !== origin || head.id !== previous.head))) {
		add(latest, incoming({ origin, recipient: item.id, thread }, item).text,
			["replay", origin, id, JSON.stringify(thread.messages), thread.closed, thread.closedBy]);
		return events;
	}
	const messages = thread.messages;
	let legacyEnd = 0;
	while (legacyEnd < messages.length && messages[legacyEnd].action !== "message") legacyEnd++;
	if (legacyEnd > (previous?.version ?? 0)) {
		const legacy = { ...thread, messages: messages.slice(0, legacyEnd), closedBy: undefined };
		const position = cursor(item, legacy);
		if (position) add(position, incoming({ origin, recipient: item.id, thread: legacy }, item).text);
	}
	let lastSend = messages.length - 1;
	while (lastSend >= 0 && messages[lastSend].author === origin) lastSend--;
	const owed = request(thread, thread.participants![0])?.recipient === item.id;
	let context: string[] = [];
	if (legacyEnd && messages[legacyEnd - 1].action === "ask" && item.id === thread.participants![0] && !previous) {
		context.push(`You asked: ${messages[legacyEnd - 1].text}`);
	}
	for (let i = Math.max(legacyEnd, previous?.version ?? 0); i < messages.length; i++) {
		const message = messages[i];
		if (message.author !== origin) {
			if (message.needsReply) context.push(`You asked: ${message.text}`);
			continue;
		}
		const required = owed && i > lastSend && message.needsReply;
		const state = thread.closed ? `Closed: ${thread.closed}` : required ? "Reply required" : "No reply required for this message";
		const lines = [`Message from ${origin} · thread ${id} · ${state}`, ...context, message.text];
		if (required) lines.push(`Decide or escalate. When ready, reply with message to ${origin} in this thread.`);
		add({ origin, thread: id, version: i + 1, head: message.id }, lines.join("\n"));
		context = [];
	}
	if (thread.closedBy === origin) add(latest, `Thread ${id} with ${origin} closed: ${thread.closed}. No reply required.`);
	return events;
}

function observations(snapshot: StoreSnapshot, item: BacklogItem, stream = false) {
	const questions: Update[] = [];
	const info: Update[] = [];
	const seenQuestions: BakeryData["seenQuestions"] = [];
	for (const thread of conversations(snapshot, item.id)) {
		const latest = cursor(item, thread);
		if (!latest) continue;
		seenQuestions.push(latest);
		if (unread(item, thread)) {
			if (stream) {
				questions.push(...incomingEvents(item, thread, latest));
				continue;
			}
			const message = incoming({ origin: latest.origin, thread, recipient: item.id }, item);
			(message.priority ? questions : info).push({ text: message.text,
				identity: ["incoming", latest.origin, latest.thread, latest.version, latest.head, thread.closed, thread.closedBy] });
		}
	}
	const answers: Update[] = [];
	const children: Update[] = [];
	const seenAnswers: BakeryData["seenAnswers"] = [];
	const seenChildren: BakeryData["seenChildren"] = [];
	const seenCheckpoints = new Map(item.bakery?.seenCheckpoints?.map(({ id, count }) => [id, count]));
	const outstanding = pending(snapshot).some(q => q.origin === item.id);
	let unfinished = false, review = !!item.bakery?.pullRequests?.length;
	for (const thread of item.bakery?.threads ?? []) {
		const seen = item.bakery?.seenAnswers?.find((entry) => entry.thread === thread.id)?.version ?? 0;
		let version = seen, question = "";
		for (let i = seen; i < thread.messages.length; i++) {
			const message = thread.messages[i];
			if (message.action === "ask") question = message.text;
			if (message.action !== "answer") continue;
			const first = version === seen;
			version = i + 1;
			const label = thread.kind === "guidance_change" ? "Guidance request" : "Question";
			const action = thread.participants ? "Review this reply." : "Apply the decision and relay it to affected children.";
			answers.push({ identity: ["answer", thread.id, version],
				text: `${thread.participants ? "Reply" : "Inbox"} · thread ${thread.id}\n${label}: ${question}\nRequest answered by ${message.author}: ${message.text}\n${action}`,
				accept: first ? data => {
					data.seenAnswers = [...(data.seenAnswers ?? []).filter(s => s.thread !== thread.id), { thread: thread.id, version: i + 1 }];
				} : undefined });
		}
		if (version) seenAnswers.push({ thread: thread.id, version });
	}
	for (const { item: child } of snapshot.items.values()) {
		if (child.parent !== item.id && handoffParent(snapshot, child) !== item.id) continue;
		const { id, status } = child;
		if (child.bakery?.checkpoints?.length) {
			for (const [offset, { checkpoint, index }] of unseenCheckpoints(item, child).entries()) {
				children.push({ identity: ["checkpoint", id, index, checkpoint.commit],
					text: `Child ${id} checkpoint (not final): ${child.title}\n${handoff(item, child, checkpoint)}`,
					accept: offset ? undefined : data => {
						data.seenCheckpoints = [...(data.seenCheckpoints ?? []).filter(s => s.id !== id), { id, count: index + 1 }];
					} });
			}
			seenCheckpoints.set(id, child.bakery.checkpoints.length);
		}
		if (status !== "done" && status !== "dropped" && status !== "in_review") {
			unfinished = true;
			continue;
		}
		if (status === "in_review") review = true;
		const deliveries = child.bakery?.deliveries?.length ?? 0;
		const completions = child.bakery?.completions?.length;
		const position = { id, status, deliveries, ...(completions && { completions }) } as const;
		seenChildren.push(position);
		const seen = item.bakery?.seenChildren?.find((entry) => entry.id === id);
		if (seen?.status === status && seen.deliveries === deliveries && seen.completions === completions) continue;
		const result = status !== "dropped" ? child.bakery?.deliveries?.at(-1) : undefined;
		const details = result ? handoff(item, child, result) : status === "dropped"
			? "Reassess any work that depended on this child." : "No delivery recorded. Verify the outcome independently.";
		const completion = status === "done" && child.bakery?.completions?.at(-1);
		children.push({ identity: ["child", id, status, deliveries, completions, child.bakery?.deliveries?.at(-1)?.commit], latest: `child:${id}`,
			text: `Child ${id} ${status}: ${child.title}\n${completion ? `Completion: ${completion.summary}\n` : ""}${details}`,
			accept: data => {
				data.seenChildren = [...(data.seenChildren ?? []).filter(s => s.id !== id), position];
			} });
	}
	const prs: Update[] = [];
	for (const { url, pending } of item.bakery?.supervision ?? []) {
		if (!pending) continue;
		prs.push({ identity: ["pr", url, pending.version], latest: `pr:${url}`,
			text: `PR update ${url}: ${pending.categories.join(", ")}. Check current authority and GitHub before acting.`,
			accept: data => {
				const pr = data.supervision?.find(p => p.url === url);
				if (pr?.pending?.version !== pending.version) return;
				if (data.wait) data.wait.ready ??= "pr";
				delete pr.pending;
			} });
	}
	const events = [...questions, ...answers, ...children, ...prs, ...info];
	return { events, prs, review, incoming: questions.length + info.length, seenQuestions, answers, children, seenAnswers, seenChildren, seenCheckpoints, outstanding, unfinished };
}

export function suspend(snapshot: StoreSnapshot, id: string, reason: string): boolean {
	if (!Value.Check(text, reason)) throw new Error("expected a nonblank reason");
	const item = itemFor(snapshot, id);
	const changes = observations(snapshot, item);
	if (changes.events.length) return false;
	const blocked = item.dependsOn?.some(key => {
		const status = snapshot.items.get(key)?.item.status;
		return status !== "done" && status !== "in_review";
	});
	if (!changes.outstanding && !changes.unfinished && !changes.review && !blocked) throw new Error("no outstanding questions, unfinished children, owned PRs or prerequisites");
	const data = item.bakery ??= {};
	// A reopened child may complete again with the same terminal status.
	data.seenChildren = changes.seenChildren;
	// Legacy waits could only rely on implementation, answers or prerequisites.
	data.wait = { reason, ...(changes.review && !blocked && { review: true }) };
	return true;
}

function ready(wait: NonNullable<BakeryData["wait"]>, changes: ReturnType<typeof observations>): WakeKind | undefined {
	if (changes.incoming) return "question";
	// A child handoff takes priority even if an answer arrived first.
	if (changes.children.length) return "handoff";
	if (wait.ready === true) return wait.until === "child_completed" ? "handoff" : "answer";
	if (wait.ready) return wait.ready;
	if (changes.answers.length) return "answer";
	if (changes.prs.length) return "pr";
	if (!changes.outstanding && !changes.unfinished && !(wait.review && changes.review)) return "exhausted";
}

export function wakeReason(snapshot: StoreSnapshot, id: string): WakeKind | undefined {
	const item = snapshot.items.get(id)?.item;
	if (item?.bakery?.wait) return ready(item.bakery.wait, observations(snapshot, item));
}

export function preview(snapshot: StoreSnapshot, id: string, stream = false) {
	return observations(snapshot, itemFor(snapshot, id), stream).events;
}

export function takeUpdates(snapshot: StoreSnapshot, id: string): string[] {
	const item = itemFor(snapshot, id);
	const data = item.bakery ??= {};
	const changes = observations(snapshot, item);
	// Reading updates must not consume a wake while a worker is shutting down.
	if (data.wait) data.wait.ready = ready(data.wait, changes);
	for (const event of changes.prs) event.accept!(data);
	data.seenQuestions = changes.seenQuestions;
	data.seenAnswers = changes.seenAnswers;
	data.seenChildren = changes.seenChildren;
	if (changes.seenCheckpoints.size) data.seenCheckpoints = Array.from(changes.seenCheckpoints, ([id, count]) => ({ id, count }));
	return changes.events.map(event => event.text);
}
