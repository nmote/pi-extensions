import { randomUUID } from "node:crypto";
import { type Static, Type } from "typebox";
import { pullRequestUrl, validateBranch } from "../backlog/pull-requests.ts";
import { assertAvailable, type StoreSnapshot } from "../backlog/store.ts";
import { feedbackSchema, invalidatePR, retireRecheck, type Supervision } from "../backlog/supervision.ts";

const feedback = Type.Array(feedbackSchema, { minItems: 1 });
export const requestSchema = Type.Object({ pr: Type.String(), feedback }, { additionalProperties: false });
export const maintenanceSchema = Type.Object({
	pr: Type.String(), retire: Type.Optional(feedback), invalidate: Type.Optional(Type.Boolean()),
	stackCiWait: Type.Optional(Type.Boolean()),
	mergeHold: Type.Optional(Type.Union([Type.String({ pattern: "\\S" }), Type.Literal(false)], {
		description: "All conditions and verification steps. Resubmit after each attempt, even unchanged; false only once verified safe.",
	})),
	prerequisite: Type.Optional(Type.Object({ url: Type.String(), destination: Type.String() }, { additionalProperties: false })),
}, { additionalProperties: false });

export function changeFeedback(pr: Supervision, entries: Static<typeof feedback>, retire = false) {
	for (const { url: link, author, version, thread } of entries) {
		const anchor = link.slice(pr.url.length);
		if (link.slice(0, pr.url.length).toLowerCase() !== pr.url || !/^(?:#(?:discussion_r|issuecomment-|pullrequestreview-)|\/files#r)[1-9]\d*$/.test(anchor)) {
			throw new Error(`Expected a GitHub comment or review link on ${pr.url}`);
		}
		if (!author || !version || /\s/.test(author + version) || (thread !== undefined && !/^\S+$/.test(thread))) {
			throw new Error("Supply the author, exact version and optional thread ID");
		}
		const url = pr.url + anchor;
		const list = pr.feedback ?? [];
		const index = list.findIndex(f => f.url === url && f.author === author && f.version === version && f.thread === thread);
		if (retire && index >= 0) list.splice(index, 1);
		else if (!retire && index < 0) list.push({ url, author, version, ...(thread && { thread }) });
		else continue;
		pr.feedback = list;
		pr.revision = randomUUID();
	}
}

export function startWait(pr: Supervision) {
	pr.deadline ??= Date.now() + 2 * 60 * 60 * 1000;
}

export function maintain(pr: Supervision, snapshot: StoreSnapshot, input: Static<typeof maintenanceSchema>, now = Date.now()) {
	if (input.mergeHold !== undefined) {
		retireRecheck(pr);
		if (input.mergeHold === false) delete pr.mergeHold;
		else {
			const reason = input.mergeHold.trim();
			if (!reason) throw new Error("Expected a nonblank merge hold");
			const since = pr.mergeHold?.since ?? now;
			const hour = 3_600_000;
			const interval = now - since < hour ? hour / 6 : now - since < 24 * hour ? hour : 6 * hour;
			pr.mergeHold = { reason, since, ...pr.mergeHold && { lastAttempt: now }, nextCheck: now + interval };
		}
	}
	if (input.invalidate) invalidatePR(pr);
	if (input.retire) changeFeedback(pr, input.retire, true);
	if (input.stackCiWait === true) startWait(pr);
	if (input.stackCiWait === false) {
		delete pr.deadline;
		delete pr.expired;
	}
	if (!input.prerequisite) return;
	const { destination } = input.prerequisite;
	const url = pullRequestUrl(input.prerequisite.url);
	if (pr.prerequisite?.url === url && pr.prerequisite.destination === destination) return;
	if (pr.merge) throw new Error("Invalidate merge authorization before changing the stack prerequisite");
	if (url === pr.url || !url.startsWith(pr.url.slice(0, pr.url.lastIndexOf("/") + 1))) throw new Error("Expected another PR in the same repository");
	const owner = [...snapshot.items.values()].find(({ item }) => item.bakery?.pullRequests?.some(ref => ref.url === url));
	if (!owner) throw new Error("Stack prerequisite must be a recorded PR");
	assertAvailable(snapshot, owner.item.id);
	validateBranch(destination);
	pr.prerequisite = { url, destination };
	pr.revision = randomUUID();
}
