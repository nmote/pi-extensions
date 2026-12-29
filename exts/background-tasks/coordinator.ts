import { randomUUID } from "node:crypto";
import { appendUsage, usageOwner, type UsageOwner } from "../shared/background-usage.ts";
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
import { BASH_INTERRUPTION_TYPE, BASH_STATE_ENTRY, bashState, nextBashId, restoreBashState, type BashDispatch } from "./bash/history.ts";
import { BashJobs, type BashJob } from "./bash/jobs.ts";
import { bashOutcomeMessage, bashOutcomeType, commandPreview } from "./bash/render.ts";
import { latestAssistantId, readBackgroundReceipts, type BackgroundDispatch } from "../shared/background-delivery.ts";
import type { SubagentManager, SubagentSnapshot, UsageTotals } from "./subagents/manager.ts";
import { summarizePurpose } from "./subagents/purpose.ts";
import { isInterrupted } from "./subagents/status.ts";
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
} from "./subagents/state.ts";

const INTERRUPTION_TYPE = "subagents-interrupted";
export const SUBAGENT_NOTIFICATION_TYPE = "subagents-outcome";
export const VIBE_RECOVERY_WARNING = "Check for side effects: loading a Vibe session may resume unfinished work.";

interface Task extends BackgroundDispatch {
	owner?: UsageOwner;
	childId: string;
	taskNumber: number;
	ended?: boolean;
	lost?: boolean;
}

const usageKind = "subagent";
const usageNote = (id: string) => `subagent task ${id}`;
const isDispatchTool = (name: string) => name === "subagent" || name === "subagent_continue" || name === "bash";
const isActive = (item: SubagentSnapshot) => item.status === "starting" || item.status === "running";
const isHeadless = (ctx: ExtensionContext) => ctx.mode === "print" || ctx.mode === "json";

function notificationIds(details: unknown): string[] {
	if (!details || typeof details !== "object" || !("taskIds" in details) || !Array.isArray(details.taskIds)) return [];
	return details.taskIds.filter((id): id is string => typeof id === "string");
}

function outcomeIds(type: string, details: unknown): string[] {
	if (type === SUBAGENT_NOTIFICATION_TYPE) return notificationIds(details);
	if (type === bashOutcomeType && details && typeof details === "object" && "taskId" in details && typeof details.taskId === "string") {
		return [details.taskId];
	}
	return [];
}

interface Delivery {
	ids: string[];
	draft: CustomMessageEntryDraft;
}

function recordedWork(branch: readonly SessionEntry[]) {
	const { acknowledged, delivered } = readBackgroundReceipts(branch, isDispatchTool, outcomeIds);
	return {
		acknowledged: (item: BackgroundDispatch | BashDispatch) => "job" in item
			? acknowledged(item, ({ toolName, details }) => toolName === "bash" && !!details && typeof details === "object"
				&& "jobId" in details && details.jobId === item.job.id)
			: acknowledged(item),
		delivered,
	};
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
		task, cwd, model, thinkingLevel, phase, startedAt, updatedAt, taskEndedAt,
		failureKind, previousFailure, activity, contextUsage, usage, totalUsage,
	} = snapshot;
	// ACP tool titles can contain transcript payloads.
	const safePhase = (message: string) => snapshot.backend === "vibe" && /^(running|finished|failed) /.test(message)
		? "tool activity" : message;
	const assignment = truncateHead(task, { maxBytes: 2_048, maxLines: 24 });
	return structuredClone({
		task: assignment.truncated ? `${assignment.content}… (see dispatch receipt)` : task,
		cwd, model, thinkingLevel, phase: safePhase(phase), startedAt, updatedAt, taskEndedAt,
		failureKind, previousFailure, contextUsage, usage, totalUsage, vibeSessionId,
		activity: activity.filter((entry) => entry.at >= startedAt).slice(-8)
			.map(({ at, message }) => ({ at, message: safePhase(message) })),
	});
}

export class SubagentCoordinator {
	readonly jobs: BashJobs;
	private readonly bashRecords = new Map<string, BashDispatch>();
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
	private idleWakePending = false;
	private wakeup?: ReturnType<typeof setImmediate>;
	private waiter?: () => void;

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly ctx: ExtensionContext,
		private readonly manager: SubagentManager,
		private readonly onJobsChanged?: () => void,
	) {
		this.jobs = new BashJobs({
			start: (job, toolCallId) => this.onBashStart(job, toolCallId),
			change: () => { if (!this.fenced) onJobsChanged?.(); },
			end: (job) => this.onBashEnd(job),
		}, nextBashId(ctx.sessionManager.getEntries()));
	}

	restore(): void {
		const branch = this.ctx.sessionManager.getBranch();
		try {
			const { runs, outcomes } = restoreSubagentState(branch);
			this.manager.restore(runs, this.ctx.cwd);
			this.runs = this.manager.persistedState();
			for (const outcome of outcomes) this.outcomes.set(outcome.taskId, outcome);
			this.reconcile({ restoring: true });
			this.notifyInterruptions(branch);
		} catch (error) {
			this.report("restore subagent state", error);
		}
		try {
			this.restoreBash(branch);
		} catch (error) {
			this.report("restore background Bash state", error);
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

	private restoreBash(branch: readonly SessionEntry[]): void {
		const { acknowledged, delivered } = recordedWork(branch);
		const noticed = new Set(branch.flatMap((entry) => entry.type === "custom_message" && entry.customType === BASH_INTERRUPTION_TYPE
			? notificationIds(entry.details) : []));
		const interrupted: BashDispatch[] = [];
		const recent: BashJob[] = [];
		for (const record of restoreBashState(branch)) {
			if (record.disposition === "discarded" || !acknowledged(record)) continue;
			const { job } = record;
			if (record.disposition === "interrupted" || job.status === "running") {
				if (!noticed.has(record.taskId)) interrupted.push(record);
				recent.push({
					...job, status: "cancelled", endedAt: job.endedAt ?? Date.now(),
					output: [job.output, "[Interrupted on session restore; job was not restarted.]"].filter(Boolean).join("\n\n"),
				});
			} else {
				recent.push(job);
				if (job.status !== "cancelled" && !delivered.has(record.taskId)) this.bashRecords.set(job.id, record);
			}
		}
		this.jobs.restore(recent);
		if (!interrupted.length) return;
		const lines = interrupted.map(({ job }) => `- ${job.id}: ${commandPreview(job.command)}`);
		this.pi.sendMessage({
			customType: BASH_INTERRUPTION_TYPE, display: true, details: { taskIds: interrupted.map(({ taskId }) => taskId) },
			content: `Interrupted Bash jobs:\n${lines.join("\n")}\nThese jobs were not restarted. Check for side effects before repeating work.`,
		}, { triggerTurn: false });
	}

	private newDispatch(toolCallId: string): BackgroundDispatch {
		return { taskId: randomUUID(), dispatchEntryId: latestAssistantId(this.ctx.sessionManager.getBranch()), toolCallId };
	}

	private onBashStart(job: BashJob, toolCallId: string): void {
		if (this.fenced) return;
		const record = { ...this.newDispatch(toolCallId), job: { ...job } };
		this.bashRecords.set(job.id, record);
		this.saveBash(record);
		this.changed();
	}

	private onBashEnd(job: BashJob): void {
		const record = this.bashRecords.get(job.id);
		if (!record || this.closed) return;
		record.job = { ...job };
		if (job.status === "cancelled") {
			if (this.fenced) record.disposition = "interrupted";
			this.bashRecords.delete(job.id);
		}
		this.saveBash(record);
		this.changed();
	}

	private saveBash(record: BashDispatch): void {
		try {
			this.pi.appendEntry(BASH_STATE_ENTRY, bashState(record));
		} catch (error) {
			this.report("save background Bash state", error);
		}
	}

	onTaskStart(snapshot: SubagentSnapshot, toolCallId: string): void {
		if (this.fenced) return;
		this.tasks.set(snapshot.id, { ...this.newDispatch(toolCallId), owner: usageOwner(this.pi), childId: snapshot.id, taskNumber: snapshot.taskNumber });
		this.changed();
	}

	onTaskEnd(snapshot: SubagentSnapshot, delta: UsageTotals): void {
		if (this.closed) return;
		const task = this.tasks.get(snapshot.id);
		if (!task || task.taskNumber !== snapshot.taskNumber || task.ended) return;
		task.ended = true;
		const { cost, ...tokens } = delta;
		if (Object.values(tokens).some((value) => value > 0) || Object.values(cost).some((value) => typeof value === "number" && value > 0)) {
			this.usage.set(task.taskId, { owner: task.owner, taskId: task.taskId, model: snapshot.model || "unknown", delta: structuredClone(delta) });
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
			if (this.hasOutstandingWork()) this.failOneShot();
		}
		this.fenced = true;
		this.clearWakeup();
		this.waiter?.();
	}

	afterShutdown(): void {
		this.reconcile();
		this.flushUsage();
		this.flushState();
		this.closed = true;
	}

	async turnEnd(event: TurnEndEvent, ctx: ExtensionContext): Promise<BoundaryResult | undefined> {
		this.idleWakePending = false;
		if (event.outcome === "aborted" || ctx.signal?.aborted) this.pause();
		this.reconcile({ completedDispatch: event.messageEntryId });
		if (this.fenced || this.paused || event.outcome !== "completed") return;
		this.reconcileInFlight(event);
		const result = this.propose(event);
		if (result) return result;
		if (!isHeadless(ctx) || event.message.role !== "assistant" || event.message.stopReason !== "stop"
			|| event.toolResults.length || event.continue || event.context.pendingMessages.length) return;
		while (!this.fenced && !ctx.signal?.aborted && !ctx.hasPendingMessages() && this.hasActiveWork()) {
			await this.waitForChange(ctx.signal);
			if (ctx.signal?.aborted) this.pause();
			if (this.fenced || this.paused) break;
			this.reconcile();
			const ready = this.propose(event);
			if (ready) return ready;
		}
	}

	beforeSettle(event: AgentBeforeSettleEvent, ctx: ExtensionContext): BoundaryResult | undefined {
		this.idleWakePending = false;
		this.reconcile({ completedDispatch: "all" });
		if (this.fenced || this.paused || ctx.signal?.aborted) return;
		if (event.outcome !== "completed") {
			if (isHeadless(ctx) && this.hasOutstandingWork()) this.failOneShot();
			return;
		}
		this.reconcileInFlight(event);
		const result = this.propose(event);
		if (!result && isHeadless(ctx) && !event.continue && !event.context.pendingMessages.length
			&& this.hasOutstandingWork()) this.failOneShot();
		return result;
	}

	settled(event: AgentSettledEvent, ctx: ExtensionContext): void {
		this.idleWakePending = false;
		if (event.aborted) this.pause();
		this.reconcile({ completedDispatch: "all" });
		this.inFlight.clear();
		this.wake(ctx);
	}

	messageEnd(event: MessageEndEvent, ctx: ExtensionContext): void {
		if (ctx.signal?.aborted) this.pause();
		else if (event.message.role === "user" || event.message.role === "assistant") this.paused = false;
		// Pi persists the message after its extension handlers return.
		if (event.message.role === "custom" && outcomeIds(event.message.customType, event.message.details).length) this.changed();
	}

	widgetTasks(): { runs: SubagentSnapshot[]; jobs: BashJob[] } {
		const runs = this.manager.activeSnapshots();
		for (const { childId, taskNumber, status, presentation } of this.outcomes.values()) {
			if (presentation) runs.push({ ...presentation, id: childId, taskNumber, status, phase: "pending delivery" });
		}
		const jobs = this.jobs.status().filter((job) => job.status === "running");
		for (const { job } of this.bashRecords.values()) {
			if (job.status !== "running") jobs.push(job);
		}
		return { runs, jobs };
	}

	hasOutstandingWork(): boolean {
		return this.hasActiveWork() || this.hasPendingOutcomes();
	}

	private hasActiveWork(): boolean {
		return this.pendingCancels > 0 || this.manager.activeCount() > 0 || this.jobs.activeCount() > 0;
	}

	private hasPendingOutcomes(): boolean {
		return this.outcomes.size > 0 || [...this.bashRecords.values()].some(({ job }) => job.status !== "running");
	}

	private pause(): void {
		this.paused = true;
		this.clearWakeup();
		this.waiter?.();
	}

	private clearWakeup(): void {
		if (this.wakeup) clearImmediate(this.wakeup);
		this.wakeup = undefined;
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
		if (this.outcomes.delete(id)) {
			this.dirty = true;
			if (!this.fenced) this.onJobsChanged?.();
		}
	}

	private ready(): Delivery[] {
		if (!this.hasPendingOutcomes()) return [];
		const { acknowledged } = recordedWork(this.ctx.sessionManager.getBranch());
		const ready = (item: BackgroundDispatch) => !this.inFlight.has(item.taskId) && acknowledged(item);
		const deliveries: Delivery[] = [];
		const outcomes = [...this.outcomes.values()].filter(ready);
		if (outcomes.length) deliveries.push({ ids: outcomes.map(({ taskId }) => taskId), draft: outcomeMessage(outcomes) });
		for (const item of this.bashRecords.values()) {
			if (item.job.status !== "running" && ready(item)) {
				deliveries.push({ ids: [item.taskId], draft: bashOutcomeMessage(item.job, item.taskId) });
			}
		}
		return deliveries;
	}

	private reconcile({ completedDispatch, restoring = false }: { completedDispatch?: string; restoring?: boolean } = {}): void {
		if (this.closed) return;
		if (this.outcomes.size || this.bashRecords.size || completedDispatch && this.tasks.size) {
			const { acknowledged, delivered } = recordedWork(this.ctx.sessionManager.getBranch());
			const lost = (item: BackgroundDispatch) => !this.fenced
				&& (completedDispatch === "all" || completedDispatch === item.dispatchEntryId) && !acknowledged(item);
			for (const [id, outcome] of this.outcomes) {
				if (delivered.has(id) || restoring && !acknowledged(outcome)) this.drop(id);
			}
			this.suppressStaleOutcomes();
			for (const task of this.tasks.values()) {
				if (task.lost || !lost(task)) continue;
				task.lost = true;
				this.drop(task.taskId);
				const current = this.manager.status().find((item) => item.id === task.childId);
				if (current?.taskNumber === task.taskNumber && isActive(current)) {
					this.cancelLost("subagent", this.manager.cancel(task.childId));
				}
			}
			for (const [id, record] of this.bashRecords) {
				if (delivered.has(record.taskId) || lost(record)) {
					this.bashRecords.delete(id);
					if (!this.fenced) this.onJobsChanged?.();
					this.inFlight.delete(record.taskId);
					if (!delivered.has(record.taskId)) {
						this.saveBash({ ...record, disposition: "discarded" });
						if (record.job.status === "running") this.cancelLost("Bash job", this.jobs.cancel(id));
					}
				}
			}
		}
		this.flushState();
		this.flushUsage();
	}

	private cancelLost(kind: string, cancellation: Promise<unknown>): void {
		this.pendingCancels++;
		void cancellation.catch((error) => this.report(`cancel unacknowledged ${kind}`, error)).finally(() => {
			this.pendingCancels--;
			this.changed();
		});
	}

	private reconcileInFlight(event: BoundaryState): void {
		if (!this.inFlight.size) return;
		const pending = new Set([
			...event.context.pendingMessages.flatMap((message) => message.role === "custom" ? outcomeIds(message.customType, message.details) : []),
			...event.entries.flatMap((entry) => entry.type === "custom_message" ? outcomeIds(entry.customType, entry.details) : []),
		]);
		for (const id of this.inFlight) if (!pending.has(id)) this.inFlight.delete(id);
	}

	private propose(event: BoundaryState): BoundaryResult | undefined {
		const ready = this.ready();
		if (!ready.length) return;
		for (const { ids } of ready) for (const id of ids) this.inFlight.add(id);
		return { entries: [...event.entries, ...ready.map(({ draft }) => draft)], continue: true };
	}

	private wake(ctx: ExtensionContext): void {
		if (this.fenced || this.paused || this.oneShotFailed || this.idleWakePending || ctx.signal?.aborted) return;
		// Busy runs use boundary drafts. A queued steer cannot be retracted on cancellation.
		if (!ctx.isIdle()) return;
		// Pi defers sends during agent_settled, while still reporting idle.
		// Only one send may start the next run; its boundary handles the rest.
		const first = this.ready()[0];
		if (!first) return;
		const { type: _, ...message } = first.draft;
		for (const id of first.ids) this.inFlight.add(id);
		this.idleWakePending = true;
		try {
			this.pi.sendMessage(message, { triggerTurn: true, deliverAs: "steer" });
		} catch (error) {
			this.idleWakePending = false;
			for (const id of first.ids) this.inFlight.delete(id);
			this.report(`send ${message.customType === SUBAGENT_NOTIFICATION_TYPE ? "subagent" : "Bash"} outcome`, error);
		}
	}

	private changed(): void {
		this.waiter?.();
		if (this.fenced || this.paused || this.wakeup) return;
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
				appendUsage(this.pi, { kind: usageKind, provider: "subagent", model: record.model, usage: record.delta, note }, record.owner);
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
		this.report("deliver background outcomes", new Error("Supervisor did not reach a runnable boundary; resume to inspect saved state"));
	}

	private report(action: string, error: unknown): void {
		const message = `Could not ${action}: ${error instanceof Error ? error.message : String(error)}`;
		if (this.reported.get(action) === message) return;
		this.reported.set(action, message);
		if (this.ctx.hasUI) this.ctx.ui.notify(message, "error");
		else console.error(message);
	}
}
