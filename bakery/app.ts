import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { readCosts } from "../exts/backlog/costs.ts";
import type { SyncReport } from "../exts/backlog/history.ts";
import { restoreResponsibility, runBacklogOperations } from "../exts/backlog/operations.ts";
import { assertAvailable, type BacklogStore, formatItem, type StoreSnapshot, timestamp } from "../exts/backlog/store.ts";
import { bindingChange, dueHold, mergedPRs, notifyHold, notifyPR } from "../exts/backlog/supervision.ts";
import { assertStoreAvailable } from "../exts/bakery/availability.ts";
import { supervisor } from "../exts/bakery/start.ts";
import { briefing, mutateTask, steering } from "../exts/backlog/task.ts";
import { freshRecipients, pending, wakeReason } from "../exts/backlog/threads.ts";
import { expandHome } from "../exts/backlog/repo.ts";
import { publishActivity } from "../exts/shared/bakery-groups.ts";
import { workerLimits } from "./policy.ts";
import { type Activity, type App, assigned, deliveryMode, dependencyBlock, pausedBy, type Run, schedule, type View } from "./model.ts";
import { cleanup } from "./cleanup.ts";
import { PRMonitor } from "./pr-monitor.ts";
import type { Lookup } from "./prs.ts";
import { reconcile } from "./pr-refresh.ts";
import { envelope, parseHeader } from "./protocol.ts";
import { assignment, dependencyWarning, resumeState } from "./prompt.ts";
import { acquireScheduler, assertTaskStopped, launch, type Worker } from "./worker.ts";
import { workspace } from "./workspace.ts";

function append(run: Run, entry: Activity) {
	run.activity.push(entry);
	if (run.activity.length > 200) {
		run.activity.shift();
		run.discarded = (run.discarded ?? 0) + 1;
	}
}

function preview(text: string) {
	return text.length > 500 ? `${text.slice(0, 500)}… [truncated]` : text;
}

export function activity(run: Run, event: Record<string, any>) {
	const { message, assistantMessageEvent: delta, toolCallId: id, toolName: name } = event;
	const entries = run.activity;
	if (event.type === "background_tasks") {
		run.backgroundTasks = event.tasks;
	} else if (event.type === "session_cost") {
		if (Number.isFinite(event.cost)) run.cost = event.cost;
	} else if (event.type === "message_end" && message.role === "user") {
		const text = typeof message.content === "string" ? message.content : message.content.map((part: any) => part.text).join("\n");
		append(run, { kind: "bakery", text });
	} else if (event.type === "message_end" && message.role === "assistant") {
		run.model = message.model;
		run.tokens += message.usage?.totalTokens ?? 0;
		if (message.errorMessage) append(run, { kind: "error", text: message.errorMessage });
	} else if (delta?.type === "text_start") append(run, { kind: "assistant", text: "" });
	else if (delta?.type === "text_delta") {
		const last = entries.at(-1);
		if (last?.kind === "assistant") last.text += delta.delta;
		else append(run, { kind: "assistant", text: delta.delta });
	} else if (event.type === "tool_execution_start") {
		append(run, { kind: "tool", id, name, args: preview(JSON.stringify(event.args)), status: "running", text: "" });
	} else if (event.type === "tool_execution_end") {
		const text = preview(event.result?.content?.find((part: any) => part.type === "text")?.text ?? "");
		const status = event.isError ? "error" : "success";
		const call = entries.find(entry => entry.kind === "tool" && entry.id === id && entry.status === "running");
		if (call?.kind === "tool") {
			call.status = status;
			call.text = text;
		} else append(run, { kind: "tool", id, name, args: "", status, text });
	} else return false;
	return true;
}

// Keep dispatch identity distinct so a pending confirmation cannot target a later run.
export function startSession(recent: Run[], run: Run, session: string) {
	run.session = session;
	const index = recent.findIndex(previous => previous.session === session);
	if (index < 0) return;
	const [previous] = recent.splice(index, 1);
	run.priorMs = (previous.priorMs ?? 0) + Math.max(0, previous.ended! - previous.started);
	run.tokens = previous.tokens;
	run.cost = previous.cost;
	run.model = previous.model;
	run.activity = previous.activity;
	run.discarded = previous.discarded;
	append(run, { kind: "marker", text: `${new Date(run.started).toISOString()} · Resumed` });
}

export function endSession(recent: Run[], run: Run, ended: number) {
	delete run.backgroundTasks;
	run.ended = ended;
	if (run.suspended) append(run, { kind: "marker", text: `${new Date(ended).toISOString()} · Suspended` });
	let completed = 0;
	return [run, ...recent].filter(entry => entry.suspended || ++completed <= 20);
}

interface Job {
	repo: string;
	run: Run;
	cancel: AbortController;
	worker?: Worker;
	pausing?: boolean;
	monitor?: (snapshot: StoreSnapshot) => void;
	done?: Promise<void>;
}

export async function schedulerSnapshot(store: BacklogStore, now = Date.now()) {
	function* due(snapshot: StoreSnapshot) {
		const merged = mergedPRs(snapshot);
		for (const { item } of snapshot.items.values()) {
			if (item.assignedTo !== "bakery" || item.status === "done" || item.status === "dropped" || snapshot.blocked?.has(item.id)) continue;
			for (const pr of item.bakery?.supervision ?? []) {
				const expired = !pr.expired && pr.deadline !== undefined && pr.deadline <= now;
				const edge = pr.prerequisite;
				const recheck = !pr.mergeHold?.notified && dueHold(pr, now);
				if (expired || recheck || (edge && !edge.merged && merged.has(edge.url)) || bindingChange(pr, merged)) yield { item, pr, expired, recheck, merged };
			}
		}
	}
	const snapshot = await store.load();
	if (due(snapshot).next().done) return snapshot;
	return store.withLock(async locked => {
		const writes = new Map<string, string>();
		for (const { item, pr, expired, recheck, merged } of due(await locked.load())) {
			reconcile(pr, merged);
			if (recheck) notifyHold(pr);
			if (expired) {
				pr.expired = true;
				notifyPR(pr, "stack CI wait expired");
			}
			item.updated = timestamp();
			writes.set(item.id, formatItem(item));
		}
		if (writes.size) await locked.commit(writes, []);
		return locked.load();
	});
}

// Bound the ordinary Pi queue so a burst can't indefinitely delay control messages.
const steeringWindow = 3;

export class Bakery implements App {
	private readonly listeners = new Set<() => void>();
	private readonly survivors = new Map<string, string>();
	private readonly held = new Map<string, () => Promise<void>>();
	private readonly state: View = {
		globalPaused: false, survivors: this.survivors, costs: new Map(), warnings: [], conflicts: [],
		snapshot: { items: new Map(), errors: new Map() }, inbox: [], active: [], recent: [], errors: new Map(), blockers: new Map(), missingPolicies: new Set(), stopping: false,
	};
	private failure = 0;
	private readonly jobs = new Map<string, Job>();
	private startup?: Promise<void>;
	private loop?: Promise<void>;
	private wake = new AbortController();

	readonly prs: PRMonitor;
	constructor(readonly store: BacklogStore, private readonly startWorker = launch, lookup?: Lookup) {
		this.prs = new PRMonitor(store, () => { this.wake.abort(); this.notify(); }, lookup);
	}
	view() { return this.state; }
	subscribe(fn: () => void) {
		this.listeners.add(fn);
		return () => { this.listeners.delete(fn); };
	}
	private notify() { for (const fn of this.listeners) fn(); }
	private notice(error: unknown) { this.state.notice = String(error); this.notify(); }
	interrupt(id: string, reason = new Error("Interrupted; retry when ready")) {
		const job = this.jobs.get(id);
		if (!job || job.cancel.signal.aborted) return;
		job.cancel.abort(reason);
		void job.worker?.interrupt().catch(error => this.notice(error));
	}
	toggleGlobalPause() {
		this.state.globalPaused = !this.state.globalPaused;
		if (this.state.globalPaused) for (const job of this.jobs.values()) this.pauseIfNeeded(job, this.state.snapshot);
		this.wake.abort();
		this.notify();
	}
	async setPaused(id: string, paused: boolean, expected?: string | null) {
		const snapshot = await mutateTask(this.store, id, (item, snapshot) => {
			if (expected !== undefined && (item.bakery?.pausedAt ?? null) !== expected) throw new Error("Pause changed; inspect again");
			if (paused) (item.bakery ??= {}).pausedAt ??= new Date().toISOString();
			else if (item.bakery) delete item.bakery.pausedAt;
			return snapshot;
		});
		this.state.snapshot = snapshot;
		this.wake.abort();
		if (paused) for (const job of this.jobs.values()) this.pauseIfNeeded(job, snapshot);
		this.notify();
	}
	private pauseIfNeeded(job: Job, snapshot: StoreSnapshot) {
		const { id } = job.run;
		const item = snapshot.items.get(id)?.item;
		if (job.pausing || (!this.state.globalPaused && (!item || !pausedBy(snapshot, item)))) return;
		job.pausing = true;
		void job.worker?.pause(true).catch(error => {
			if (this.jobs.get(id) === job) this.interrupt(id, new Error(String(error)));
		});
	}
	private fail(id: string, error: string) {
		this.state.errors.set(id, error);
		(this.state.errorVersions ??= new Map()).set(id, ++this.failure);
	}
	retry(id: string) {
		this.state.errors.delete(id);
		this.state.errorVersions?.delete(id);
		this.wake.abort();
		this.notify();
	}
	async quit() {
		this.state.stopping = true;
		const refresh = this.prs.stop();
		this.wake.abort();
		for (const id of this.jobs.keys()) this.interrupt(id);
		this.notify();
		await this.startup;
		await this.loop;
		await refresh;
	}
	start() { return this.startup ??= this.initialize(); }

	private async initialize() {
		const limits = workerLimits();
		this.reconciled(await this.store.sync());
		const release = await acquireScheduler(this.store);
		this.loop = this.watch(limits).finally(release);
	}

	private reconciled(report: SyncReport) {
		this.state.warnings = [...report.warnings];
		this.state.conflicts = [...report.conflicts];
		this.notify();
	}

	private reservations() { return [...this.jobs.keys(), ...this.survivors.keys()]; }

	private async watch(limits: ReturnType<typeof workerLimits>) {
		let published: string | undefined;
		const syncWarnings = this.state.warnings;
		while (!this.state.stopping) {
			this.wake = new AbortController();
			try {
				for (const id of this.survivors.keys()) {
					if (this.state.errors.has(id)) continue;
					try {
						await assertTaskStopped(this.store, id);
						await assertStoreAvailable(this.store, id);
						await this.releaseWorkspace(id);
						this.survivors.delete(id);
					} catch (error) { this.fail(id, String(error)); }
				}
				const [snapshot, costs] = await Promise.all([
					schedulerSnapshot(this.store),
					readCosts(this.store).catch(() => this.state.costs),
				]);
				if (this.state.stopping || this.wake.signal.aborted) continue;
				void this.prs.tick(snapshot);
				const { candidates, policyWarnings, ...status } = schedule(snapshot, this.state.errors, this.reservations());
				Object.assign(this.state, { snapshot, costs, ...status });
				this.state.warnings = [...syncWarnings, ...policyWarnings];
				this.state.conflicts = snapshot.conflicts ?? [];
				for (const job of this.jobs.values()) {
					try { job.monitor?.(snapshot); }
					catch (error) { this.interrupt(job.run.id, new Error(String(error))); }
				}
				const remaining = new Map(limits.repositories);
				const reserve = (repo: string) => {
					const slots = remaining.get(repo);
					if (slots === undefined) return true;
					if (slots <= 0) return false;
					remaining.set(repo, slots - 1);
					return true;
				};
				for (const job of this.jobs.values()) reserve(job.repo);
				for (const repo of this.survivors.values()) reserve(repo);
				for (const next of candidates) {
					if (this.state.globalPaused || this.state.stopping || this.jobs.size + this.survivors.size >= limits.global) break;
					const repo = expandHome(snapshot.items.get(next.id)!.item.repos[0]);
					if (!reserve(repo)) continue;
					const run: Run = { ...next, started: Date.now(), tokens: 0, activity: [] };
					const job: Job = { repo, run, cancel: new AbortController() };
					this.jobs.set(run.id, job);
					this.state.active.push(run);
					job.done = this.dispatch(job, snapshot);
				}
				const active = this.reservations(), failed = [...this.state.errors.keys()];
				const key = JSON.stringify([active, failed]);
				if (key !== published) {
					publishActivity(this.store, active, failed);
					published = key;
				}
				this.notify();
			} catch (error) {
				for (const id of this.jobs.keys()) this.interrupt(id, new Error(`Cannot monitor assignment: ${error}`));
				this.notice(error);
			}
			await delay(700, undefined, { signal: this.wake.signal }).catch(() => {});
		}
		await Promise.all(Array.from(this.jobs.values(), job => job.done));
	}

	private async releaseWorkspace(id: string) {
		await this.held.get(id)?.();
		this.held.delete(id);
	}

	private async dispatch(job: Job, original: StoreSnapshot) {
		const { run, cancel: { signal } } = job;
		const { id } = run;
		try {
			const stored = original.items.get(id)!;
			const delivery = deliveryMode(original, stored.item);
			const eligible = (snapshot: StoreSnapshot) => {
				signal.throwIfAborted();
				assertAvailable(snapshot, id);
				const others = this.reservations().filter(key => key !== id);
				return !job.pausing && sameRepo(snapshot, original, id) && schedule(snapshot, this.state.errors, others).candidates
					.some(next => next.id === id && next.recovery === run.recovery);
			};
			await assertTaskStopped(this.store, id);
			await assertStoreAvailable(this.store, id, signal);
			const ws = await workspace(this.store, stored.item, signal, delivery);
			if (ws.release) this.held.set(id, ws.release);
			let resume = ws.sessionFile ? resumeState(id, SessionManager.open(ws.sessionFile).getBranch()) : undefined;
			if (resume) {
				const prior = this.state.recent.find(run => run.session === ws.session);
				if (prior?.outcome === "paused") resume = "paused";
				else if (prior && prior.outcome !== "finished" && !prior.suspended) resume = "interrupted";
			}
			const changed = new Error("Assignment changed during startup");
			if (stored.item.status === "open") {
				await runBacklogOperations(this.store, [{ action: "update", id, status: "in_progress" }], {
					cwd: ws.physical, scheduler: true, beforeWrite: snapshot => {
						if (snapshot.items.get(id)?.item.status !== "open" || !eligible(snapshot)) throw changed;
					},
				}).catch(error => { if (error !== changed) throw error; });
			}
			const start = await mutateTask(this.store, id, (item, snapshot) => {
				if (!eligible(snapshot) || (item.status !== "in_progress" && item.status !== "in_review")) return;
				if (deliveryMode(snapshot, item) !== delivery) throw changed;
				const data = item.bakery ??= {};
				if (data.base !== ws.base || data.branch !== ws.branch || data.sessions?.at(-1) !== stored.item.bakery?.sessions?.at(-1)) {
					throw new Error("Workspace changed during startup");
				}
				// Persist the wake before the worker can acknowledge its steering message.
				if (item.status === "in_review") data.followUp = true;
				if (data.sessions?.at(-1) !== ws.session) (data.sessions ??= []).push(ws.session);
				const wait = data.wait && { reason: data.wait.reason, wake: wakeReason(snapshot, id) };
				delete data.wait;
				if (!resume) delete data.reviewed;
				if (run.recovery) data.recovery = { reason: run.recovery, seen: false };
				else if (data.recovery?.seen) delete data.recovery;
				const updates = briefing(item, snapshot);
				const text = assignment(item, snapshot, updates, delivery, resume, wait);
				return { parent: supervisor(snapshot, item)?.id, blocker: dependencyBlock(snapshot, item),
					prompt: envelope(id, resume ? "resume" : "assignment", text, updates.receipt) };
			}, restoreResponsibility);
			if (!start || job.pausing) return;
			signal.throwIfAborted();
			await assertStoreAvailable(this.store, id, signal);
			startSession(this.state.recent, run, ws.session);
			if (ws.poolGrowth) append(run, { kind: "bakery", text: ws.poolGrowth });
			let dispatched = false;
			const inFlight = new Map<string, string | undefined>();
			const queued = new Set<string>();
			const worker = job.worker = this.startWorker({ ...ws, store: this.store, id, delivery, prompt: start.prompt, onEvent: event => {
				if (event.type === "pause_compaction_failed") {
					const text = `#${id} pause compaction failed: ${event.error}`;
					append(run, { kind: "error", text });
					return this.notice(text);
				}
				if (event.type === "message_end") {
					const { message } = event;
					const header = message.role === "user" ? parseHeader(id, message.content) : undefined;
					if (header?.kind === "assignment" || header?.kind === "resume") dispatched = true;
					if (header?.kind === "steer" && header.receipt) inFlight.delete(header.receipt);
					// The extension handled this receipt before RPC emitted message_end. Discard any older read.
					if (header || (message.role === "toolResult" && message.details?.receipt)) this.wake.abort();
				}
				if (activity(run, event)) this.notify();
			} });
			this.notify();
			let blocker = start.blocker, parent = start.parent;
			let dependencyPaused = false;
			const failed = (error: unknown) => { if (this.jobs.get(id) === job) this.interrupt(id, new Error(String(error))); };
			job.monitor = snapshot => {
				if (signal.aborted) return;
				assertAvailable(snapshot, id);
				const current = snapshot.items.get(id);
				if (!current || !assigned(current.item) || current.item.repos[0] !== stored.item.repos[0]) {
					if (current?.item.status === "done" && (current.item.bakery?.deliveries?.length !== stored.item.bakery?.deliveries?.length ||
						current.item.bakery?.completions?.length !== stored.item.bakery?.completions?.length)) return;
					return this.interrupt(id);
				}
				if (deliveryMode(snapshot, current.item) !== delivery) throw new Error("Delivery authority changed; retry task");
				this.pauseIfNeeded(job, snapshot);
				if (job.pausing || dependencyPaused || current.item.bakery?.wait) return;
				const dependency = dependencyBlock(snapshot, current.item);
				if (dependency && !blocker && !freshRecipients(snapshot).has(id) && !pending(snapshot).some(q => q.recipient === id)) {
					dependencyPaused = true;
					void worker.pause().catch(failed);
					return;
				}
				const next = supervisor(snapshot, current.item)?.id;
				if (dependency !== blocker || parent !== next) {
					const warning = dependency === blocker ? "" : dependency ? dependencyWarning(dependency) : "Prerequisites complete. Resume dependent work.";
					const route = parent === next ? "" : next ? `Supervisor changed. Message ${next} with needsReply for decisions.` : "No active supervisor. Use ask for decisions.";
					parent = next;
					blocker = dependency;
					void worker.steer(envelope(id, "steer", [warning, route].filter(Boolean).join("\n"))).catch(failed);
				}
				if (!dispatched) return;
				// Preserve discovery order across scans, but render only events still outstanding.
				const events = new Map(steering(current.item, snapshot).map(e => [e.receipt, e]));
				for (const key of queued) if (!events.has(key)) queued.delete(key);
				for (const key of events.keys()) if (!inFlight.has(key)) queued.add(key);
				for (const key of queued) {
					if (inFlight.size >= steeringWindow) break;
					const { latest, text } = events.get(key)!;
					// Don't queue superseded revisions behind a still-pending version of the same state.
					if (latest && [...inFlight.values()].includes(latest)) continue;
					queued.delete(key);
					inFlight.set(key, latest);
					void worker.steer(envelope(id, "steer", text, key)).catch(failed);
				}
			};
			run.outcome = await worker.done;
			delete job.monitor;
			if (run.outcome === "finished") {
				await assertStoreAvailable(this.store, id);
				await this.releaseWorkspace(id);
				if (delivery !== "findings" || ws.physical !== ws.cwd) {
					await cleanup(this.store, stored.item, ws, delivery).catch(error => this.notice(`Cleanup: ${error}`));
				}
			} else if (signal.aborted || run.outcome === "interrupted") throw signal.reason ?? new Error("Interrupted; retry when ready");
			run.suspended = run.outcome === "suspended" || run.outcome === "paused";
		} catch (error) {
			await job.worker?.interrupt().catch(e => { if (e !== error) this.notice(e); });
			run.outcome = String(error);
			try { await assertTaskStopped(this.store, id); }
			catch (unsafe) {
				this.survivors.set(id, job.repo);
				run.outcome = String(unsafe);
			}
			this.fail(id, run.outcome);
		} finally {
			if (!this.survivors.has(id)) await this.releaseWorkspace(id).catch(error => this.notice(error));
			this.jobs.delete(id);
			this.state.active.splice(this.state.active.indexOf(run), 1);
			this.wake.abort();
			if (run.session) this.state.recent = endSession(this.state.recent, run, Date.now());
			this.notify();
		}
	}
}

function sameRepo(a: StoreSnapshot, b: StoreSnapshot, id: string) {
	const repos = a.items.get(id)?.item.repos;
	return !!repos && repos[0] === b.items.get(id)?.item.repos[0];
}
