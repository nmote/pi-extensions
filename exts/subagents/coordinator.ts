import { randomUUID } from "node:crypto";
import {
	truncateHead,
	type AgentBeforeSettleEvent,
	type AgentSettledEvent,
	type BoundaryResult,
	type BoundaryState,
	type CustomMessageEntryDraft,
	type ExtensionAPI,
	type ExtensionContext,
	type MessageEndEvent,
	type SessionEntry,
	type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import type { SubagentManager, SubagentSnapshot, UsageTotals } from "./manager.ts";
import { summarizePurpose } from "./purpose.ts";
import { isInterrupted } from "./status.ts";
import {
	OUTCOME_MAX_BYTES,
	OUTCOME_MAX_LINES,
	pendingSubagentUsage,
	restoreSubagentState,
	restoreSubagentUsage,
	SUBAGENT_STATE_ENTRY,
	SUBAGENT_USAGE_ENTRY,
	subagentState,
	type OutcomePresentation,
	type PendingSubagentOutcome,
	type PendingSubagentUsage,
	type PersistedSubagentRun,
	type SubagentNotificationDetails,
} from "./state.ts";

const INTERRUPTION_TYPE = "subagents-interrupted";
export const SUBAGENT_NOTIFICATION_TYPE = "subagents-outcome";
export const VIBE_RECOVERY_WARNING = "Check for side effects: loading a Vibe session may resume unfinished work.";

type Dispatch = Pick<PendingSubagentOutcome, "taskId" | "childId" | "taskNumber" | "dispatchEntryId" | "toolCallId">;
interface Task extends Dispatch {
	ended?: boolean;
	lost?: boolean;
}

const usageKind = "subagent";
const usageNote = (id: string) => `subagent task ${id}`;
const isDispatchTool = (name: string) => name === "subagent" || name === "subagent_continue";
const callKey = (entryId: string, callId: string) => `${entryId}:${callId}`;
const isActive = (item: SubagentSnapshot) => item.status === "starting" || item.status === "running";
const isHeadless = (ctx: ExtensionContext) => ctx.mode === "print" || ctx.mode === "json";

function notificationIds(details: unknown): string[] {
	if (!details || typeof details !== "object" || !("taskIds" in details) || !Array.isArray(details.taskIds)) return [];
	return details.taskIds.filter((id): id is string => typeof id === "string");
}

function recordedWork(entries: readonly SessionEntry[]) {
	const acknowledged = new Set<string>();
	const delivered = new Set<string>();
	let assistantId: string | undefined;
	for (const entry of entries) {
		if (entry.type === "custom_message" && entry.customType === SUBAGENT_NOTIFICATION_TYPE) {
			for (const id of notificationIds(entry.details)) delivered.add(id);
		} else if (entry.type === "message") {
			const { message } = entry;
			if (message.role === "assistant") assistantId = entry.id;
			else if (message.role === "toolResult" && assistantId && !message.isError) {
				if (isDispatchTool(message.toolName)) acknowledged.add(callKey(assistantId, message.toolCallId));
				for (const call of message.nestedCalls?.calls ?? []) {
					if (call.status === "ok" && isDispatchTool(call.name)) acknowledged.add(callKey(assistantId, call.id));
				}
			}
		}
	}
	return { acknowledged, delivered };
}

function outcomeMessage(outcomes: PendingSubagentOutcome[]): CustomMessageEntryDraft {
	let content = "";
	const cards = outcomes.map((item) => {
		const { childId, taskNumber, status, sessionFile, backend, recoverable, presentation } = item;
		const followup = status === "idle" || recoverable ? ` Use subagent_continue with id ${childId} for a follow-up.` : "";
		const warning = status === "failed" && recoverable && backend === "vibe" ? ` ${VIBE_RECOVERY_WARNING}` : "";
		const session = sessionFile ? `\nSession: ${sessionFile}` : "";
		if (content) content += "\n\n---\n\n";
		content += `Subagent ${childId} · task ${taskNumber} ${status === "failed" ? "failed" : "finished"}\n\n`;
		const outputStart = content.length;
		content += item.output;
		const outputEnd = content.length;
		content += `\n\nSee subagent_status for current state.${followup}${warning}${session}`;
		return { childId, taskNumber, status, sessionFile, backend, recoverable, presentation, outputStart, outputEnd };
	});
	return {
		type: "custom_message", customType: SUBAGENT_NOTIFICATION_TYPE, display: true, content,
		details: { taskIds: outcomes.map((item) => item.taskId), cards } satisfies SubagentNotificationDetails,
	};
}

function outcomePresentation(snapshot: SubagentSnapshot, vibeSessionId?: string): OutcomePresentation {
	const {
		agent, task, cwd, model, thinkingLevel, phase, startedAt, updatedAt, taskEndedAt,
		failureKind, previousFailure, activity, contextUsage, usage, totalUsage,
	} = snapshot;
	// ACP tool titles can contain transcript payloads.
	const safePhase = (message: string) => snapshot.backend === "vibe" && /^(running|finished|failed) /.test(message)
		? "tool activity" : message;
	const assignment = truncateHead(task, { maxBytes: 2_048, maxLines: 24 });
	return structuredClone({
		agent, task: assignment.truncated ? `${assignment.content}… (see dispatch receipt)` : task,
		cwd, model, thinkingLevel, phase: safePhase(phase), startedAt, updatedAt, taskEndedAt,
		failureKind, previousFailure, contextUsage, usage, totalUsage, vibeSessionId,
		activity: activity.filter((entry) => entry.at >= startedAt).slice(-8)
			.map(({ at, message }) => ({ at, message: safePhase(message) })),
	});
}

export class SubagentCoordinator {
	private readonly tasks = new Map<string, Task>();
	private readonly outcomes = new Map<string, PendingSubagentOutcome>();
	private readonly usage = new Map<string, PendingSubagentUsage>();
	private readonly inFlight = new Set<string>();
	private readonly reported = new Map<string, string>();
	private runs: PersistedSubagentRun[] = [];
	private dirty = false;
	private fenced = false;
	private closed = false;
	private paused = false;
	private oneShotFailed = false;
	private pendingCancels = 0;
	private wakeup?: ReturnType<typeof setImmediate>;
	private waiter?: () => void;

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly ctx: ExtensionContext,
		private readonly manager: SubagentManager,
	) {}

	restore(): void {
		try {
			const branch = this.ctx.sessionManager.getBranch();
			const { runs, outcomes } = restoreSubagentState(branch);
			this.manager.restore(runs);
			this.runs = this.manager.persistedState();
			for (const outcome of outcomes) this.outcomes.set(outcome.taskId, outcome);
			this.reconcile({ restoring: true });
			this.notifyInterruptions(branch);
		} catch (error) {
			this.report("restore subagent state", error);
		}

		const entries = this.ctx.sessionManager.getEntries();
		const recorded = this.recordedUsage(entries);
		for (const entry of entries) {
			if (entry.type !== "custom" || entry.customType !== SUBAGENT_USAGE_ENTRY) continue;
			try {
				const record = restoreSubagentUsage(entry.data);
				if (!recorded.has(usageNote(record.taskId))) this.usage.set(record.taskId, record);
			} catch (error) {
				this.report("restore subagent usage", error);
			}
		}
		this.flushUsage();
		// Session startup can start a user prompt before an idle wakeup is safe.
		this.changed();
	}

	private notifyInterruptions(branch: readonly SessionEntry[]): void {
		const interrupted = this.runs.map(({ snapshot }) => snapshot).filter((s) => isInterrupted(s.status, s.failureKind));
		if (!interrupted.length) return;
		const delivered = new Set(branch.flatMap((entry) => entry.type === "custom_message" && entry.customType === INTERRUPTION_TYPE
			? notificationIds(entry.details) : []));
		const key = (s: SubagentSnapshot) => `${s.id}:${s.taskNumber}`;
		const pending = interrupted.filter((s) => !delivered.has(key(s)));
		if (!pending.length) return;
		const lines = pending.map(({ id, taskNumber, task, recoverable, backend }) => {
			const recovery = recoverable ? "subagent_continue available"
				: backend === "vibe" ? "cannot continue: no saved Vibe session ID" : "cannot continue: saved session missing or unreadable";
			return `- ${id} · task ${taskNumber} (idle; ${recovery}): ${summarizePurpose(task)}`;
		});
		lines.push("Inspect existing changes before repeating work.");
		if (pending.some((s) => s.backend === "vibe" && s.recoverable)) lines.push(VIBE_RECOVERY_WARNING);
		this.pi.sendMessage({
			customType: INTERRUPTION_TYPE, display: true, details: { taskIds: pending.map(key) },
			content: `Interrupted subagent tasks:\n${lines.join("\n")}`,
		}, { triggerTurn: false });
	}

	onTaskStart(snapshot: SubagentSnapshot, toolCallId: string): void {
		if (this.fenced) return;
		const dispatchEntryId = this.ctx.sessionManager.getBranch().reverse().find(
			(entry) => entry.type === "message" && entry.message.role === "assistant",
		)?.id ?? "";
		this.tasks.set(snapshot.id, { taskId: randomUUID(), childId: snapshot.id, taskNumber: snapshot.taskNumber, dispatchEntryId, toolCallId });
		this.changed();
	}

	onTaskEnd(snapshot: SubagentSnapshot, delta: UsageTotals): void {
		if (this.closed) return;
		const task = this.tasks.get(snapshot.id);
		if (!task || task.taskNumber !== snapshot.taskNumber || task.ended) return;
		task.ended = true;
		const { cost, ...tokens } = delta;
		if (Object.values(tokens).some((value) => value > 0) || Object.values(cost).some((value) => typeof value === "number" && value > 0)) {
			this.usage.set(task.taskId, { taskId: task.taskId, model: snapshot.model || "unknown", delta: structuredClone(delta) });
			this.flushUsage();
		}
		if (!task.lost && task.dispatchEntryId && !isInterrupted(snapshot.status, snapshot.failureKind)
			&& (snapshot.status === "idle" || snapshot.status === "completed" || snapshot.status === "failed")) {
			const { taskId, childId, taskNumber, dispatchEntryId, toolCallId } = task;
			const text = snapshot.status === "failed" ? snapshot.error || "Unknown failure" : snapshot.output || "(no output)";
			const marker = "\n\n[Subagent output truncated.]";
			const clipped = truncateHead(text, { maxBytes: OUTCOME_MAX_BYTES - marker.length, maxLines: OUTCOME_MAX_LINES - 2 });
			const prefix = clipped.firstLineExceedsLimit
				? Buffer.from(text).subarray(0, clipped.maxBytes - 3).toString("utf8") : clipped.content;
			this.outcomes.set(taskId, {
				taskId, childId, taskNumber, dispatchEntryId, toolCallId, status: snapshot.status,
				output: prefix + (clipped.truncated ? marker : ""),
				sessionFile: snapshot.sessionFile, backend: snapshot.backend, recoverable: snapshot.recoverable,
				presentation: outcomePresentation(snapshot, snapshot.backend === "vibe"
					? this.runs.find((run) => run.snapshot.id === childId)?.vibeSessionId : undefined),
			});
			this.dirty = true;
		}
		this.changed();
	}

	onStateChange(runs: PersistedSubagentRun[]): void {
		if (this.closed) return;
		this.runs = runs;
		for (const [id, task] of this.tasks) {
			if (task.ended && !runs.some((run) => run.snapshot.id === id)) this.tasks.delete(id);
		}
		this.suppressStaleOutcomes();
		this.dirty = true;
		this.flushState();
		this.changed();
	}

	beforeShutdown(): void {
		if (isHeadless(this.ctx) && !this.paused && !this.waiter) {
			this.reconcile();
			if (this.hasActiveWork() || this.outcomes.size) this.failOneShot();
		}
		this.fenced = true;
		if (this.wakeup) clearImmediate(this.wakeup);
		this.wakeup = undefined;
		this.waiter?.();
	}

	afterShutdown(): void {
		this.reconcile();
		this.flushUsage();
		this.flushState();
		this.closed = true;
	}

	async turnEnd(event: TurnEndEvent, ctx: ExtensionContext): Promise<BoundaryResult | undefined> {
		if (event.outcome === "aborted" || ctx.signal?.aborted) this.paused = true;
		this.reconcile({ completedDispatch: event.messageEntryId });
		if (this.fenced || this.paused || event.outcome !== "completed") return;
		this.reconcileInFlight(event);
		const result = this.propose(event);
		if (result) return result;
		if (!isHeadless(ctx) || event.message.role !== "assistant" || event.message.stopReason !== "stop"
			|| event.toolResults.length || event.continue || event.context.pendingMessages.length) return;
		while (!this.fenced && !ctx.signal?.aborted && !ctx.hasPendingMessages() && this.hasActiveWork()) {
			await this.waitForChange(ctx.signal);
			if (this.fenced || ctx.signal?.aborted) break;
			this.reconcile();
			const ready = this.propose(event);
			if (ready) return ready;
		}
	}

	beforeSettle(event: AgentBeforeSettleEvent, ctx: ExtensionContext): BoundaryResult | undefined {
		this.reconcile({ completedDispatch: "all" });
		if (this.fenced || this.paused || ctx.signal?.aborted) return;
		if (event.outcome !== "completed") {
			if (isHeadless(ctx) && (this.hasActiveWork() || this.outcomes.size)) this.failOneShot();
			return;
		}
		this.reconcileInFlight(event);
		const result = this.propose(event);
		if (!result && isHeadless(ctx) && !event.continue && !event.context.pendingMessages.length
			&& (this.hasActiveWork() || this.outcomes.size)) this.failOneShot();
		return result;
	}

	settled(event: AgentSettledEvent, ctx: ExtensionContext): void {
		if (event.aborted) this.paused = true;
		this.reconcile({ completedDispatch: "all" });
		this.inFlight.clear();
		this.wake(ctx);
	}

	messageEnd(event: MessageEndEvent, ctx: ExtensionContext): void {
		if (ctx.signal?.aborted) this.paused = true;
		else if (event.message.role === "user" || event.message.role === "assistant") this.paused = false;
		// Pi persists the message after its extension handlers return.
		if (event.message.role === "custom" && event.message.customType === SUBAGENT_NOTIFICATION_TYPE) this.changed();
	}

	private hasActiveWork(): boolean {
		return this.pendingCancels > 0 || this.manager.activeCount() > 0;
	}

	private suppressStaleOutcomes(): void {
		const snapshots = new Map(this.runs.map((run) => [run.snapshot.id, run.snapshot]));
		for (const [id, outcome] of this.outcomes) {
			const current = snapshots.get(outcome.childId);
			if (current && ((current.taskNumber === outcome.taskNumber && current.status === "cancelled")
				|| (current.taskNumber > outcome.taskNumber && /^\s*Blocked:/.test(outcome.output)))) this.drop(id);
		}
	}

	private drop(id: string): void {
		this.inFlight.delete(id);
		if (this.outcomes.delete(id)) this.dirty = true;
	}

	private ready(): PendingSubagentOutcome[] {
		if (this.outcomes.size === 0) return [];
		const { acknowledged } = recordedWork(this.ctx.sessionManager.getBranch());
		return [...this.outcomes.values()].filter((item) => !this.inFlight.has(item.taskId)
			&& acknowledged.has(callKey(item.dispatchEntryId, item.toolCallId)));
	}

	private reconcile({ completedDispatch, restoring = false }: { completedDispatch?: string; restoring?: boolean } = {}): void {
		if (this.closed) return;
		if (this.outcomes.size || completedDispatch && this.tasks.size) {
			const { acknowledged, delivered } = recordedWork(this.ctx.sessionManager.getBranch());
			for (const [id, outcome] of this.outcomes) {
				if (delivered.has(id) || restoring && !acknowledged.has(callKey(outcome.dispatchEntryId, outcome.toolCallId))) this.drop(id);
			}
			this.suppressStaleOutcomes();
			if (completedDispatch && !this.fenced) {
				for (const task of this.tasks.values()) {
					if (task.lost || (completedDispatch !== "all" && task.dispatchEntryId !== completedDispatch)
						|| acknowledged.has(callKey(task.dispatchEntryId, task.toolCallId))) continue;
					task.lost = true;
					this.drop(task.taskId);
					const current = this.manager.status().find((item) => item.id === task.childId);
					if (current?.taskNumber !== task.taskNumber || !isActive(current)) continue;
					this.pendingCancels++;
					void this.manager.cancel(task.childId).catch((error) => this.report("cancel unacknowledged subagent", error)).finally(() => {
						this.pendingCancels--;
						this.changed();
					});
				}
			}
		}
		this.flushState();
		this.flushUsage();
	}

	private reconcileInFlight(event: BoundaryState): void {
		if (!this.inFlight.size) return;
		const pending = new Set([
			...event.context.pendingMessages.flatMap((message) => message.role === "custom" && message.customType === SUBAGENT_NOTIFICATION_TYPE
				? notificationIds(message.details) : []),
			...event.entries.flatMap((entry) => entry.type === "custom_message" && entry.customType === SUBAGENT_NOTIFICATION_TYPE
				? notificationIds(entry.details) : []),
		]);
		for (const id of this.inFlight) if (!pending.has(id)) this.inFlight.delete(id);
	}

	private propose(event: BoundaryState): BoundaryResult | undefined {
		const ready = this.ready();
		if (!ready.length) return;
		for (const item of ready) this.inFlight.add(item.taskId);
		return { entries: [...event.entries, outcomeMessage(ready)], continue: true };
	}

	private wake(ctx: ExtensionContext): void {
		if (this.fenced || this.paused || this.oneShotFailed || ctx.signal?.aborted) return;
		// Busy runs use boundary drafts. A queued steer cannot be retracted on cancellation.
		if (!ctx.isIdle()) return;
		const ready = this.ready();
		if (!ready.length) return;
		const { type: _, ...message } = outcomeMessage(ready);
		for (const item of ready) this.inFlight.add(item.taskId);
		try {
			this.pi.sendMessage(message, { triggerTurn: true, deliverAs: "steer" });
		} catch (error) {
			for (const item of ready) this.inFlight.delete(item.taskId);
			this.report("send subagent outcome", error);
		}
	}

	private changed(): void {
		this.waiter?.();
		if (this.fenced || this.wakeup) return;
		this.wakeup = setImmediate(() => {
			this.wakeup = undefined;
			if (this.fenced) return;
			this.reconcile();
			this.wake(this.ctx);
		});
	}

	private waitForChange(signal: AbortSignal | undefined): Promise<void> {
		return new Promise((resolve) => {
			const done = () => {
				this.waiter = undefined;
				signal?.removeEventListener("abort", done);
				resolve();
			};
			this.waiter = done;
			signal?.addEventListener("abort", done, { once: true });
			if (this.fenced || signal?.aborted || !this.hasActiveWork()) done();
		});
	}

	private flushState(): void {
		if (!this.dirty) return;
		try {
			this.pi.appendEntry(SUBAGENT_STATE_ENTRY, subagentState(this.runs, [...this.outcomes.values()]));
			this.dirty = false;
			this.reported.delete("save subagent state");
		} catch (error) {
			this.report("save subagent state", error);
		}
	}

	private recordedUsage(entries: readonly SessionEntry[]): Set<string> {
		return new Set(entries.flatMap((entry) => entry.type === "usage" && entry.kind === usageKind && entry.note ? [entry.note] : []));
	}

	private flushUsage(): void {
		if (!this.usage.size) return;
		const entries = this.ctx.sessionManager.getEntries();
		const native = this.recordedUsage(entries);
		const journaled = new Set(entries.flatMap((entry) => {
			if (entry.type !== "custom" || entry.customType !== SUBAGENT_USAGE_ENTRY) return [];
			try { return [restoreSubagentUsage(entry.data).taskId]; } catch { return []; }
		}));
		for (const [id, record] of this.usage) {
			const note = usageNote(id);
			if (native.has(note)) {
				this.usage.delete(id);
				continue;
			}
			try {
				if (!journaled.has(id)) this.pi.appendEntry(SUBAGENT_USAGE_ENTRY, pendingSubagentUsage(record));
			} catch (error) {
				this.report("save pending subagent usage", error);
				continue;
			}
			try {
				this.pi.appendUsage({ kind: usageKind, provider: "subagent", model: record.model, usage: record.delta, note });
				this.usage.delete(id);
			} catch (error) {
				this.report("record subagent usage", error);
			}
		}
		if (this.usage.size === 0) {
			this.reported.delete("save pending subagent usage");
			this.reported.delete("record subagent usage");
		}
	}

	private failOneShot(): void {
		if (this.oneShotFailed) return;
		this.oneShotFailed = true;
		process.exitCode ||= 1;
		this.report("deliver subagent outcomes", new Error("Supervisor did not reach a runnable boundary; resume to inspect saved subagent state"));
	}

	private report(action: string, error: unknown): void {
		const message = `Could not ${action}: ${error instanceof Error ? error.message : String(error)}`;
		if (this.reported.get(action) === message) return;
		this.reported.set(action, message);
		if (this.ctx.hasUI) this.ctx.ui.notify(message, "error");
		else console.error(message);
	}
}
