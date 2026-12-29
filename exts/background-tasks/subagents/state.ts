import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { UsageOwner } from "../../shared/background-usage.ts";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { type ResolvedSubagentTask, upgradeSubagentTask } from "./agents.ts";
import type { SubagentSnapshot, UsageTotals } from "./manager.ts";

export const SUBAGENT_STATE_ENTRY = "subagents-state";
export const SUBAGENT_USAGE_ENTRY = "subagents-pending-usage";

export const OUTCOME_MAX_BYTES = 8_000;
export const OUTCOME_MAX_LINES = 120;

export interface PendingSubagentOutcome {
	taskId: string;
	childId: string;
	taskNumber: number;
	dispatchEntryId: string;
	toolCallId: string;
	status: "idle" | "completed" | "failed";
	output: string;
	sessionFile?: string;
	backend?: "pi" | "vibe";
	recoverable?: boolean;
	presentation?: OutcomePresentation;
}

export interface PendingSubagentUsage {
	owner?: UsageOwner;
	taskId: string;
	model: string;
	delta: UsageTotals;
}

export interface RestoredSubagentState {
	runs: PersistedSubagentRun[];
	outcomes: PendingSubagentOutcome[];
}

export interface PersistedSubagentRun {
	snapshot: SubagentSnapshot & { backend?: "pi" | "vibe" };
	task: ResolvedSubagentTask & { backend?: "pi" | "vibe" };
	parentCwd: string;
	sessionId: string;
	sessionDir: string;
	vibeSessionId?: string;
	accountedUsage: UsageTotals;
}

const thinking = Type.Enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const count = Type.Number({ minimum: 0 });
const failureKind = Type.Enum(["provider", "aborted", "process", "protocol", "policy"]);
const usage = Type.Object({
	input: count, output: count, cacheRead: count, cacheWrite: count, totalTokens: count,
	cacheWrite1h: Type.Optional(count), reasoning: Type.Optional(count), imageOutput: Type.Optional(count),
	cost: Type.Object({ input: count, output: count, cacheRead: count, cacheWrite: count, total: count, totalFromProvider: Type.Optional(Type.Boolean()) }),
});
const backend = Type.Optional(Type.Union([Type.Literal("pi"), Type.Literal("vibe")]));
const finalMetadata = {
	task: Type.String(), cwd: Type.String(),
	model: Type.Optional(Type.String()), thinkingLevel: Type.Optional(thinking),
	phase: Type.String(), startedAt: count, updatedAt: count, taskEndedAt: Type.Optional(count),
	failureKind: Type.Optional(failureKind),
	previousFailure: Type.Optional(Type.Object({ kind: failureKind, message: Type.String() })),
	activity: Type.Array(Type.Object({ at: count, message: Type.String() })),
	contextUsage: Type.Optional(Type.Object({
		tokens: Type.Union([count, Type.Null()]), contextWindow: count,
		percent: Type.Union([count, Type.Null()]),
	})),
	usage, totalUsage: usage,
};
const presentation = Type.Object({ ...finalMetadata, vibeSessionId: Type.Optional(Type.String()) });
export type OutcomePresentation = Static<typeof presentation>;
const outcome = Type.Object({
	taskId: Type.String({ minLength: 1 }),
	childId: Type.String({ minLength: 1 }),
	taskNumber: Type.Integer({ minimum: 1 }),
	dispatchEntryId: Type.String({ minLength: 1 }),
	toolCallId: Type.String({ minLength: 1 }),
	status: Type.Union([Type.Literal("idle"), Type.Literal("completed"), Type.Literal("failed")]),
	output: Type.String({ maxLength: OUTCOME_MAX_BYTES }),
	sessionFile: Type.Optional(Type.String()),
	backend,
	recoverable: Type.Optional(Type.Boolean()),
	presentation: Type.Optional(presentation),
});
const card = Type.Object({
	...Type.Pick(outcome, ["childId", "taskNumber", "status", "sessionFile", "backend", "recoverable", "presentation"]).properties,
	// UTF-16 offsets into the existing model-facing content; never copy output into details.
	outputStart: Type.Integer({ minimum: 0 }),
	outputEnd: Type.Integer({ minimum: 0 }),
});
const notificationDetails = Type.Object({
	taskIds: Type.Array(Type.String()),
	cards: Type.Array(card, { minItems: 1 }),
});
export type SubagentNotificationDetails = Static<typeof notificationDetails>;

export function readOutcomeDetails(details: unknown): SubagentNotificationDetails | undefined {
	if (Value.Check(notificationDetails, details) && details.cards.length === details.taskIds.length) return details;
}

const pendingUsageSchema = Type.Object({
	owner: Type.Optional(UsageOwner),
	version: Type.Literal(1),
	taskId: Type.String({ minLength: 1 }),
	model: Type.String({ minLength: 1 }),
	delta: usage,
});
const runsSchema = Type.Array(
	Type.Object({
		sessionId: Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]*$" }),
		sessionDir: Type.String({ minLength: 1 }),
		vibeSessionId: Type.Optional(Type.String()),
		parentCwd: Type.String({ minLength: 1 }),
		accountedUsage: usage,
		task: Type.Object({
			task: Type.String(), cwd: Type.String({ minLength: 1 }), sessionCwd: Type.Optional(Type.String({ minLength: 1 })), backend,
			model: Type.Optional(Type.String()), thinkingLevel: Type.Optional(thinking),
			autoApproveMode: Type.Optional(Type.String()), systemPrompt: Type.String(),
			tools: Type.Optional(Type.Array(Type.String())),
		}),
		snapshot: Type.Object({
			...finalMetadata,
			id: Type.String({ minLength: 1 }), taskNumber: Type.Integer({ minimum: 1 }), backend,
			status: Type.Union(["starting", "running", "waiting", "idle", "completed", "failed", "cancelled"].map((status) => Type.Literal(status))),
			question: Type.Optional(Type.Object({
				question: Type.String(), context: Type.Optional(Type.String()), options: Type.Optional(Type.Array(Type.String())),
			})),
			output: Type.Optional(Type.String()), error: Type.Optional(Type.String()),
			sessionFile: Type.Optional(Type.String()), recoverable: Type.Optional(Type.Boolean()),
		}),
	}),
);
const schema = Type.Union([
	Type.Object({ version: Type.Literal(1), runs: runsSchema }),
	Type.Object({ version: Type.Literal(2), runs: runsSchema, outcomes: Type.Array(outcome) }),
]);

type SavedSnapshot = Omit<SubagentSnapshot, "status"> & {
	status: SubagentSnapshot["status"] | "waiting";
	question?: { question: string; context?: string; options?: string[] };
};

// Saved questions become ordinary output, not pending requests.
export function upgradeSubagentSnapshot(snapshot: SavedSnapshot): SubagentSnapshot {
	const { status, question } = snapshot;
	if (status !== "waiting" && question === undefined) return snapshot as SubagentSnapshot;
	const { question: _, ...rest } = snapshot;
	const output = question
		? [`Blocked: ${question.question}`, question.context, question.options?.join(" | "), rest.output].filter(Boolean).join("\n\n")
		: rest.output;
	return status === "waiting"
		? { ...rest, output, status: "idle", phase: "asked supervisor", taskEndedAt: rest.taskEndedAt ?? rest.updatedAt }
		: { ...rest, output, status };
}

export function subagentState(runs: PersistedSubagentRun[], outcomes: PendingSubagentOutcome[] = []) {
	return { version: 2, runs, outcomes };
}

export function restoreSubagentState(entries: readonly SessionEntry[]): RestoredSubagentState {
	const entry = [...entries].reverse().find((entry) => entry.type === "custom" && entry.customType === SUBAGENT_STATE_ENTRY);
	if (!entry || entry.type !== "custom") return { runs: [], outcomes: [] };
	if (!Value.Check(schema, entry.data)) throw new Error("Invalid or unsupported saved subagent state");
	const { runs } = structuredClone(entry.data) as { runs: Array<Omit<PersistedSubagentRun, "snapshot"> & { snapshot: SavedSnapshot }> };
	const outcomes = entry.data.version === 2 ? structuredClone(entry.data.outcomes) : [];
	// Don't carry legacy labels into subsequent checkpoints.
	for (const run of runs) {
		Reflect.deleteProperty(run.task, "agent");
		Reflect.deleteProperty(run.snapshot, "agent");
	}
	for (const item of outcomes) if (item.presentation) Reflect.deleteProperty(item.presentation, "agent");
	return {
		runs: runs.map((run) => ({ ...run, snapshot: upgradeSubagentSnapshot(run.snapshot), task: upgradeSubagentTask(run.task) })),
		outcomes,
	};
}

export function restoreSubagents(entries: readonly SessionEntry[]): PersistedSubagentRun[] {
	return restoreSubagentState(entries).runs;
}

export function pendingSubagentUsage(record: PendingSubagentUsage) {
	return { version: 1, ...record };
}

export function restoreSubagentUsage(data: unknown): PendingSubagentUsage {
	if (!Value.Check(pendingUsageSchema, data)) throw new Error("Invalid or unsupported saved subagent usage");
	const { taskId, model, delta, owner } = structuredClone(data);
	return { taskId, model, delta, ...(owner && { owner }) };
}
