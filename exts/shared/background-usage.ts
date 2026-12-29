import type { ExtensionAPI, ExtensionContext, UsageRecord } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

export const UsageOwner = Type.Object({ id: Type.String(), sessionId: Type.String() });
export type UsageOwner = Static<typeof UsageOwner>;

export type UsageReporter = (record: UsageRecord) => void;

export const USAGE_START = "background-usage:start";
export const USAGE_RECORDED = "background-usage:recorded";

/** Snapshot the association without requiring the backlog extension. */
export function usageOwner(pi: ExtensionAPI): UsageOwner | undefined {
	let owner: UsageOwner | undefined;
	pi.events?.emit(USAGE_START, (value: UsageOwner) => { owner = value; });
	return owner;
}

export function appendUsage(pi: ExtensionAPI, record: UsageRecord, owner: UsageOwner | undefined) {
	// Both calls are synchronous: the listener can identify the just-appended usage entry.
	pi.appendUsage(record);
	pi.events?.emit(USAGE_RECORDED, owner);
}

/** Isolates verdict handling from reporter failures; the production reporter surfaces append errors itself. */
export function reportUsageSafely(reporter: UsageReporter | undefined, record: UsageRecord): void {
	try {
		reporter?.(record);
	} catch {
		// Usage accounting must not change the model verdict.
	}
}

/** Controls when background model usage may be appended to the current session leaf. */
export class UsageLifecycle {
	private generation = 0;
	private closed = true;
	private navigationLeaf: string | null | undefined;

	capture(): number {
		return this.generation;
	}

	allows(stamp: number): boolean {
		return !this.closed && this.navigationLeaf === undefined && stamp === this.generation;
	}

	startSession(): void {
		this.generation++;
		this.closed = false;
		this.navigationLeaf = undefined;
	}

	startNavigation(leafId: string | null): void {
		this.generation++;
		this.navigationLeaf = leafId;
	}

	completeNavigation(): void {
		this.generation++;
		this.navigationLeaf = undefined;
	}

	startTurn(session: Pick<ExtensionContext["sessionManager"], "getBranch">): void {
		if (this.closed || this.navigationLeaf === undefined) return;
		// Model and other session changes can advance the leaf after a veto.
		if (this.navigationLeaf !== null && !session.getBranch().some((entry) => entry.id === this.navigationLeaf)) return;
		this.generation++;
		this.navigationLeaf = undefined;
	}

	shutdown(): void {
		this.generation++;
		this.closed = true;
		this.navigationLeaf = undefined;
	}
}

export function createBestEffortUsageReporter(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	lifecycle: UsageLifecycle,
): UsageReporter {
	const stamp = lifecycle.capture();
	const owner = usageOwner(pi);
	return (record) => {
		if (!lifecycle.allows(stamp)) return;
		try {
			appendUsage(pi, record, owner);
		} catch (error) {
			try {
				ctx.ui.notify(
					`${record.kind}: could not record model usage: ${error instanceof Error ? error.message : String(error)}`,
					"warning",
				);
			} catch {
				// Usage accounting must not change the model verdict.
			}
		}
	};
}
