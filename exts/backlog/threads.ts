import { randomUUID } from "node:crypto";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { BacklogItem, StoreSnapshot } from "./store.ts";

const strict = { additionalProperties: false };
const text = Type.String({ pattern: "\\S" });
const session = Type.String({ pattern: "^[a-zA-Z0-9_][a-zA-Z0-9_-]*$" });
const ref = Type.String({ pattern: "^[^-\\s][^\\s\\x00-\\x1f]*$" });
const count = Type.Integer({ minimum: 0 });
const legacyUntil = Type.Enum(["question_answered", "child_completed"]);
const wakeKind = Type.Enum(["answer", "handoff", "question", "exhausted"]);
const threadKind = Type.Enum(["question", "guidance_change"]);
const threadSchema = Type.Object({
	id: text, kind: threadKind,
	messages: Type.Array(Type.Object({
		author: text, text: Type.String(), at: text, action: Type.Enum(["ask", "answer", "escalate"]),
	}, strict), { minItems: 1 }),
}, strict);
const bakerySchema = Type.Object({
	pausedAt: Type.Optional(Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z$" })),
	sessions: Type.Optional(Type.Array(session)),
	start: Type.Optional(Type.String({ pattern: "^(default|[a-f0-9]{40}|[a-f0-9]{64})$" })),
	base: Type.Optional(ref), branch: Type.Optional(ref),
	landing: Type.Optional(Type.Object({
		target: ref, tip: ref, commit: ref, checkpoint: Type.Optional(Type.Boolean()),
		evidence: Type.Optional(Type.Object({
			summary: text, validation: text, integration: text, integrated: Type.Optional(Type.Array(ref)),
		}, strict)),
	}, strict)),
	rebaseHandoffs: Type.Optional(Type.Array(ref)),
	integrations: Type.Optional(Type.Array(Type.Object({ child: text, commit: ref, into: ref }, strict))),
	reviewed: Type.Optional(text),
	threads: Type.Optional(Type.Array(threadSchema)),
	wait: Type.Optional(Type.Object({
		reason: text, until: Type.Optional(legacyUntil), ready: Type.Optional(Type.Union([wakeKind, Type.Boolean()])),
	}, strict)),
	recovery: Type.Optional(Type.Object({ reason: text, seen: Type.Boolean() }, strict)),
	seenQuestions: Type.Optional(Type.Array(Type.Object({ origin: text, thread: text, version: count }, strict))),
	seenAnswers: Type.Optional(Type.Array(Type.Object({ thread: text, version: count }, strict))),
	seenChildren: Type.Optional(Type.Array(Type.Object({
		id: text, status: Type.Enum(["done", "dropped"]), deliveries: count,
	}, strict))),
	seenCheckpoints: Type.Optional(Type.Array(Type.Object({ id: text, count }, strict))),
	checkpoints: Type.Optional(Type.Array(Type.Object({
		summary: text, validation: text, integration: text, repo: text, branch: ref, commit: ref, at: text,
		recipient: Type.String({ pattern: "^(local|[0-9a-hjkmnp-tv-z]{6})$" }), accepted: Type.Optional(ref),
	}, strict))),
	deliveries: Type.Optional(Type.Array(Type.Object({
		summary: text, validation: text, integration: Type.Optional(Type.String()), branch: Type.Optional(ref),
		commit: Type.Optional(ref), repo: text, at: text, cleanup: Type.Optional(text),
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
	const threads = new Map<string, Thread>();
	for (const thread of data.threads ?? []) {
		if (threads.has(thread.id)) throw invalid;
		threads.set(thread.id, thread);
		let outstanding = false;
		for (const { action, author, text } of thread.messages) {
			if (action !== "escalate" && !text.trim()) throw invalid;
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
	return item.status === "open" || item.status === "in_progress";
}

function recipient(snapshot: StoreSnapshot, origin: BacklogItem, thread: Thread): string {
	if (thread.kind === "guidance_change") return "human";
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

export function pending(snapshot: StoreSnapshot): Pending[] {
	const result: Pending[] = [];
	for (const { item } of snapshot.items.values()) {
		if (!active(item)) continue;
		for (const thread of item.bakery?.threads ?? []) {
			if (thread.messages.at(-1)?.action !== "answer") {
				result.push({ origin: item.id, thread, recipient: recipient(snapshot, item, thread) });
			}
		}
	}
	return result;
}

export function ask(item: BacklogItem, text: string, kind: ThreadKind, threadId?: string): Thread {
	if (!text.trim() || !Value.Check(threadKind, kind)) throw new Error("expected a question and valid thread kind");
	let thread: Thread;
	if (threadId !== undefined) {
		const existing = item.bakery?.threads?.find((t) => t.id === threadId);
		if (!existing || existing.kind !== kind) throw new Error("no matching thread for follow-up");
		if (existing.messages.at(-1)?.action !== "answer") throw new Error("question still awaiting an answer");
		thread = existing;
	} else {
		thread = { id: randomUUID(), kind, messages: [] };
		((item.bakery ??= {}).threads ??= []).push(thread);
	}
	thread.messages.push({ author: item.id, text, at: new Date().toISOString(), action: "ask" });
	return thread;
}

export function respond(
	snapshot: StoreSnapshot, origin: string, threadId: string, version: number,
	author: string, action: "answer" | "escalate", text: string,
): void {
	const item = itemFor(snapshot, origin);
	const thread = item.bakery?.threads?.find((t) => t.id === threadId);
	if (!active(item) || !thread || thread.messages.length !== version || thread.messages.at(-1)?.action === "answer") {
		throw new Error("stale or missing question; reread the thread");
	}
	if (thread.kind === "guidance_change" && author !== "human") throw new Error("only a human can answer guidance requests");
	const target = recipient(snapshot, item, thread);
	const interactive = target === "human" && /^session:.+$/.test(author);
	if (author !== target && !interactive) throw new Error(`question is routed to ${target}, not ${author}`);
	if (action === "escalate") {
		if (target === "human") throw new Error("only a supervisor can escalate");
	} else if (action !== "answer" || !text.trim()) throw new Error("expected a non-empty answer");
	thread.messages.push({ author, action, text, at: new Date().toISOString() });
}

export function acceptedAt(snapshot: StoreSnapshot, child: string, point: NonNullable<BakeryData["checkpoints"]>[number]) {
	return point.accepted ?? snapshot.items.get(point.recipient)?.item.bakery?.integrations?.find(r => r.child === child && r.commit === point.commit)?.into;
}

export function unseenCheckpoints(parent: BacklogItem, child: BacklogItem) {
	const seen = parent.bakery?.seenCheckpoints?.find(entry => entry.id === child.id)?.count ?? 0;
	return child.bakery?.checkpoints?.slice(seen).filter(checkpoint => checkpoint.recipient === parent.id) ?? [];
}

export function unseenQuestion(item: BacklogItem, q: Pending) {
	return !item.bakery?.seenQuestions?.some(seen => seen.origin === q.origin && seen.thread === q.thread.id && seen.version === q.thread.messages.length);
}

export function questionText(q: Pending) {
	return `Question routed to you: ${JSON.stringify(q)}`;
}

function observations(snapshot: StoreSnapshot, item: BacklogItem) {
	const incoming = pending(snapshot).filter(q => q.recipient === item.id);
	const questions = incoming.filter(q => unseenQuestion(item, q)).map(questionText);
	const seenQuestions = incoming.map(({ origin, thread }) => ({ origin, thread: thread.id, version: thread.messages.length }));
	const answers: string[] = [];
	const children: string[] = [];
	const seenAnswers: BakeryData["seenAnswers"] = [];
	const seenChildren: BakeryData["seenChildren"] = [];
	const seenCheckpoints = new Map(item.bakery?.seenCheckpoints?.map(({ id, count }) => [id, count]));
	let outstanding = false;
	let unfinished = false;
	for (const thread of item.bakery?.threads ?? []) {
		if (thread.messages.at(-1)?.action !== "answer") outstanding = true;
		const seen = item.bakery?.seenAnswers?.find((entry) => entry.thread === thread.id)?.version ?? 0;
		let version = seen;
		for (let i = seen; i < thread.messages.length; i++) {
			const message = thread.messages[i];
			if (message.action !== "answer") continue;
			version = i + 1;
			answers.push(`${thread.kind} ${thread.id} answered by ${message.author}: ${message.text}`);
		}
		if (version) seenAnswers.push({ thread: thread.id, version });
	}
	for (const { item: child } of snapshot.items.values()) {
		if (child.parent !== item.id) continue;
		const { id, status } = child;
		if (child.bakery?.checkpoints?.length) {
			for (const checkpoint of unseenCheckpoints(item, child)) {
				children.push(`Child ${id} checkpoint (not final): ${child.title}\n${JSON.stringify(checkpoint)}`);
			}
			seenCheckpoints.set(id, child.bakery.checkpoints.length);
		}
		if (status !== "done" && status !== "dropped") {
			unfinished = true;
			continue;
		}
		const deliveries = child.bakery?.deliveries?.length ?? 0;
		seenChildren.push({ id, status, deliveries });
		const seen = item.bakery?.seenChildren?.find((entry) => entry.id === id);
		if (seen?.status === status && seen.deliveries === deliveries) continue;
		const result = status === "done" && child.bakery?.deliveries?.at(-1);
		children.push(`Child ${id} ${status}: ${child.title}${result ? `\n${JSON.stringify(result)}` : ""}`);
	}
	return { questions, seenQuestions, answers, children, seenAnswers, seenChildren, seenCheckpoints, outstanding, unfinished };
}

export function suspend(snapshot: StoreSnapshot, id: string, reason: string): boolean {
	if (!Value.Check(text, reason)) throw new Error("expected a nonblank reason");
	const item = itemFor(snapshot, id);
	const changes = observations(snapshot, item);
	if (changes.questions.length || changes.answers.length || changes.children.length) return false;
	const blocked = item.dependsOn?.some(key => snapshot.items.get(key)?.item.status !== "done");
	if (!changes.outstanding && !changes.unfinished && !blocked) throw new Error("no outstanding questions, unfinished children or prerequisites");
	const data = item.bakery ??= {};
	// A reopened child may complete again with the same terminal status.
	data.seenChildren = changes.seenChildren;
	data.wait = { reason };
	return true;
}

function ready(wait: NonNullable<BakeryData["wait"]>, changes: ReturnType<typeof observations>): WakeKind | undefined {
	if (changes.questions.length) return "question";
	// A child handoff takes priority even if an answer arrived first.
	if (changes.children.length) return "handoff";
	if (wait.ready === true) return wait.until === "child_completed" ? "handoff" : "answer";
	if (wait.ready) return wait.ready;
	if (changes.answers.length) return "answer";
	if (!changes.outstanding && !changes.unfinished) return "exhausted";
}

export function wakeReason(snapshot: StoreSnapshot, id: string): WakeKind | undefined {
	const item = snapshot.items.get(id)?.item;
	if (item?.bakery?.wait) return ready(item.bakery.wait, observations(snapshot, item));
}

export function preview(snapshot: StoreSnapshot, id: string): string[] {
	const { questions, answers, children } = observations(snapshot, itemFor(snapshot, id));
	return [...questions, ...answers, ...children];
}

export function takeUpdates(snapshot: StoreSnapshot, id: string): string[] {
	const item = itemFor(snapshot, id);
	const data = item.bakery ??= {};
	const changes = observations(snapshot, item);
	// Reading updates must not consume a wake while a worker is shutting down.
	if (data.wait) data.wait.ready = ready(data.wait, changes);
	data.seenQuestions = changes.seenQuestions;
	data.seenAnswers = changes.seenAnswers;
	data.seenChildren = changes.seenChildren;
	if (changes.seenCheckpoints.size) data.seenCheckpoints = Array.from(changes.seenCheckpoints, ([id, count]) => ({ id, count }));
	return [...changes.questions, ...changes.answers, ...changes.children];
}
