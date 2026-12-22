import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { BackgroundDispatch } from "../../shared/background-delivery.ts";
import type { BashJob } from "./jobs.ts";

export const BASH_STATE_ENTRY = "bash-background-state";
export const BASH_INTERRUPTION_TYPE = "bash-interrupted";

export interface BashDispatch extends BackgroundDispatch {
	job: BashJob;
	disposition?: "interrupted" | "discarded";
}

const state = Type.Object({
	version: Type.Literal(1),
	taskId: Type.String({ minLength: 1 }),
	dispatchEntryId: Type.String(),
	toolCallId: Type.String({ minLength: 1 }),
	disposition: Type.Optional(Type.Enum(["interrupted", "discarded"])),
	job: Type.Object({
		id: Type.String({ minLength: 1 }), command: Type.String(), timeout: Type.Optional(Type.Number()),
		startedAt: Type.Number(), endedAt: Type.Optional(Type.Number()),
		status: Type.Enum(["running", "completed", "failed", "timeout", "cancelled"]),
		output: Type.String(), exitCode: Type.Optional(Type.Number()),
	}),
});

export function bashState(record: BashDispatch) {
	return { version: 1, ...record };
}

function readBashState(entry: SessionEntry): BashDispatch | undefined {
	if (entry.type === "custom" && entry.customType === BASH_STATE_ENTRY && Value.Check(state, entry.data)) return entry.data;
}

export function restoreBashState(branch: readonly SessionEntry[]): BashDispatch[] {
	const records = new Map<string, BashDispatch>();
	for (const entry of branch) {
		const record = readBashState(entry);
		if (record) records.set(record.taskId, record);
	}
	return [...records.values()];
}

export function nextBashId(entries: readonly SessionEntry[]): number {
	let next = 1;
	for (const entry of entries) {
		const id = readBashState(entry)?.job.id;
		const serial = Number(id?.match(/^b(\d+)$/)?.[1]);
		if (Number.isSafeInteger(serial) && serial >= next && serial < Number.MAX_SAFE_INTEGER) next = serial + 1;
	}
	return next;
}
