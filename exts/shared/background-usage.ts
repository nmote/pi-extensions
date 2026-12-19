import type { ExtensionAPI, ExtensionContext, UsageRecord } from "@earendil-works/pi-coding-agent";

export type UsageReporter = (record: UsageRecord) => void;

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
	return (record) => {
		if (!lifecycle.allows(stamp)) return;
		try {
			pi.appendUsage(record);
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
