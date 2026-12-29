import type { Usage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { UsageOwner } from "../shared/background-usage.ts";

export const SESSION_TOPIC_USAGE_ENTRY = "session-topic-pending-usage";
export const SESSION_TOPIC_USAGE_KIND = "session-topic";

export interface PendingSessionTopicUsage {
	owner?: UsageOwner;
	id: string;
	provider: string;
	model: string;
	usage: Usage;
}

const count = Type.Number({ minimum: 0, maximum: Number.MAX_VALUE });
const usage = Type.Object({
	input: count,
	output: count,
	cacheRead: count,
	cacheWrite: count,
	cacheWrite1h: Type.Optional(count),
	reasoning: Type.Optional(count),
	imageOutput: Type.Optional(count),
	totalTokens: count,
	cost: Type.Object({
		input: count,
		output: count,
		cacheRead: count,
		cacheWrite: count,
		total: count,
		totalFromProvider: Type.Optional(Type.Boolean()),
	}),
});
const journalEntry = Type.Object({
	owner: Type.Optional(UsageOwner),
	version: Type.Literal(1),
	id: Type.String({ minLength: 1 }),
	provider: Type.String({ minLength: 1 }),
	model: Type.String({ minLength: 1 }),
	usage,
});

export function pendingSessionTopicUsage(record: PendingSessionTopicUsage) {
	return { version: 1 as const, ...structuredClone(record) };
}

export function restoreSessionTopicUsage(data: unknown): PendingSessionTopicUsage {
	if (!Value.Check(journalEntry, data)) throw new Error("Invalid or unsupported saved session-topic usage");
	const { id, provider, model, usage: restored, owner } = structuredClone(data);
	return { id, provider, model, usage: restored, ...(owner && { owner }) };
}

export function sessionTopicUsageNote(id: string): string {
	return `${SESSION_TOPIC_USAGE_KIND} ${id}`;
}
