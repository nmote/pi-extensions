import { setTimeout as delay } from "node:timers/promises";
import { runBacklogOperations } from "../exts/backlog/operations.ts";
import { type BacklogStore, type StoreSnapshot } from "../exts/backlog/store.ts";
import { briefing, mutateTask } from "../exts/backlog/task.ts";
import { pending, wakeReason } from "../exts/backlog/threads.ts";
import { type App, assigned, deliveryMode, dependencyBlock, type Dispatch, type Run, schedule, type View } from "./model.ts";
import { cleanup } from "./cleanup.ts";
import { assignment } from "./prompt.ts";
import { assertNoSurvivors, launch, type Worker } from "./worker.ts";
import { workspace } from "./workspace.ts";

export function activity(run: Run, event: Record<string, any>) {
	const { message, assistantMessageEvent: delta, toolCallId: id, toolName: name } = event;
	const entries = run.activity;
	if (event.type === "session_cost") {
		run.cost = Number.isFinite(event.cost) ? event.cost : undefined;
	} else if (event.type === "message_end" && message.role === "user") {
		const text = typeof message.content === "string" ? message.content : message.content.map((part: any) => part.text).join("\n");
		entries.push({ kind: "bakery", text: text.slice(-2_000) });
	} else if (event.type === "message_end" && message.role === "assistant") {
		run.model = message.model;
		run.tokens += message.usage?.totalTokens ?? 0;
		if (message.errorMessage) entries.push({ kind: "error", text: message.errorMessage });
	} else if (delta?.type === "text_start") entries.push({ kind: "assistant", text: "" });
	else if (delta?.type === "text_delta") {
		const last = entries.at(-1);
		if (last?.kind === "assistant") last.text = (last.text + delta.delta).slice(-8_000);
		else entries.push({ kind: "assistant", text: delta.delta.slice(-8_000) });
	} else if (event.type === "tool_execution_start") {
		entries.push({ kind: "tool", id, name, args: JSON.stringify(event.args).slice(0, 500), status: "running", text: "" });
	} else if (event.type === "tool_execution_end") {
		const text = event.result?.content?.find((part: any) => part.type === "text")?.text?.slice(0, 500) ?? "";
		const status = event.isError ? "error" : "success";
		const call = entries.find(entry => entry.kind === "tool" && entry.id === id && entry.status === "running");
		if (call?.kind === "tool") {
			call.status = status;
			call.text = text;
		} else entries.push({ kind: "tool", id, name, args: "", status, text });
	} else return false;
	if (entries.length > 200) entries.splice(0, entries.length - 200);
	return true;
}

export class Bakery implements App {
	private readonly listeners = new Set<() => void>();
	private readonly state: View = {
		snapshot: { items: new Map(), errors: new Map() }, inbox: [], recent: [], errors: new Map(), blockers: new Map(), missingPolicies: new Set(), stopping: false,
	};
	private worker?: Worker;
	private cancellation = new AbortController();
	private loop?: Promise<void>;
	private readonly stop = new AbortController();

	constructor(readonly store: BacklogStore, private readonly startWorker = launch) {}
	view() { return this.state; }
	subscribe(fn: () => void) {
		this.listeners.add(fn);
		return () => { this.listeners.delete(fn); };
	}
	private notify() { for (const fn of this.listeners) fn(); }
	private notice(error: unknown) { this.state.notice = String(error); this.notify(); }
	interrupt() {
		if (!this.state.active || this.cancellation.signal.aborted) return;
		this.cancellation.abort(new Error("Interrupted; retry when ready"));
		void this.worker?.interrupt().catch(error => this.notice(error));
	}
	retry(id: string) { this.state.errors.delete(id); this.notify(); }
	async quit() {
		this.state.stopping = true;
		this.stop.abort();
		this.interrupt();
		this.notify();
		await this.loop;
	}
	start() { this.loop ??= this.watch(); }

	private async refresh() {
		const snapshot = await this.store.withLock(() => this.store.load());
		const { dispatch, ...status } = schedule(snapshot, this.state.errors);
		Object.assign(this.state, { snapshot, ...status });
		this.notify();
		return dispatch;
	}

	private async watch() {
		while (!this.state.stopping) {
			try {
				const next = await this.refresh();
				if (next && !this.state.stopping) {
					await assertNoSurvivors();
					if (this.state.stopping) return;
					delete this.state.notice;
					await this.dispatch(next);
					continue;
				}
			} catch (error) { this.notice(error); }
			await delay(800, undefined, { signal: this.stop.signal }).catch(() => {});
		}
	}

	private async dispatch(next: Dispatch) {
		const { id, mode } = next;
		const run: Run = { ...next, started: Date.now(), tokens: 0, activity: [] };
		this.state.active = run;
		this.cancellation = new AbortController();
		const { signal } = this.cancellation;
		this.notify();
		try {
			const stored = this.state.snapshot.items.get(id)!;
			const delivery = deliveryMode(this.state.snapshot, stored.item);
			if (mode === "task" && delivery === "pr") return;
			const ws = await workspace(this.store, stored.item, signal);
			const changed = new Error("Assignment changed during startup");
			if (mode === "task" && stored.item.status === "open") {
				await runBacklogOperations(this.store, [{ action: "update", id, status: "in_progress" }], {
					cwd: ws.cwd, beforeWrite: snapshot => {
						signal.throwIfAborted();
						const item = snapshot.items.get(id)?.item;
						if (!item || !assigned(item) || item.status !== "open" || !sameRepo(snapshot, this.state.snapshot, id) ||
							dependencyBlock(snapshot, item) || (item.bakery?.wait && !wakeReason(snapshot, id))) throw changed;
					},
				}).catch(error => { if (error !== changed) throw error; });
			}
			const start = await mutateTask(this.store, id, (item, snapshot) => {
				signal.throwIfAborted();
				if (!assigned(item) || !sameRepo(snapshot, this.state.snapshot, id) || (mode === "task" && item.status !== "in_progress")) return;
				if (deliveryMode(snapshot, item) !== delivery) throw changed;
				const data = item.bakery ??= {};
				if (mode === "answer" && !pending(snapshot).some(q => q.recipient === id)) return;
				if (mode === "task" && (dependencyBlock(snapshot, item) || (data.wait && !wakeReason(snapshot, id)))) return;
				if (data.base !== ws.base || data.branch !== ws.branch) throw new Error("Workspace changed during startup");
				if (data.sessions?.at(-1) !== ws.session) (data.sessions ??= []).push(ws.session);
				if (mode === "task") {
					delete data.wait;
					delete data.reviewed;
				}
				const updates = mode === "task" ? briefing(item, snapshot) : "";
				return { updates, prompt: assignment(item, snapshot, mode, updates, delivery) };
			});
			if (!start) return;
			signal.throwIfAborted();
			let sent = start.updates;
			const worker = this.worker = this.startWorker({ ...ws, id, mode, delivery, prompt: start.prompt, onEvent: event => {
				if (event.type === "message_end" && event.message.role === "user") sent = "";
				if (activity(run, event)) this.notify();
			} });
			let paused = false;
			const settled = new AbortController();
			const wake = () => settled.abort();
			void worker.done.then(wake, wake);
			while (!settled.signal.aborted) {
				await delay(700, undefined, { signal: settled.signal }).catch(() => {});
				if (settled.signal.aborted) break;
				await this.refresh();
				if (signal.aborted) continue;
				const snapshot = this.state.snapshot;
				const current = snapshot.items.get(id);
				if (!current || !assigned(current.item) || current.item.repos.length !== 1 || current.item.repos[0] !== stored.item.repos[0]) {
					if (current?.item.status === "done" && current.item.bakery?.deliveries?.length !== stored.item.bakery?.deliveries?.length) continue;
					this.interrupt();
					continue;
				}
				if (deliveryMode(snapshot, current.item) !== delivery) throw new Error("Delivery authority changed; retry task");
				if (mode !== "task" || paused || current.item.bakery?.wait) continue;
				if (dependencyBlock(snapshot, current.item)) {
					paused = true;
					await worker.pause();
				} else {
					const updates = briefing(current.item, snapshot);
					if (updates !== sent) {
						sent = updates;
						if (updates) await worker.steer(updates);
					}
				}
			}
			run.outcome = await worker.done;
			if (run.outcome === "finished") {
				if (mode === "task" && delivery !== "findings") {
					await cleanup(this.store, stored.item, ws, delivery).catch(error => this.notice(`Cleanup: ${error}`));
				}
			} else if (signal.aborted || run.outcome === "interrupted") throw new Error("Interrupted; retry when ready");
		} catch (error) {
			await this.worker?.interrupt().catch(e => { if (e !== error) this.notice(e); });
			run.outcome = String(error);
			this.state.errors.set(id, run.outcome);
		} finally {
			run.ended = Date.now();
			this.worker = undefined;
			this.state.active = undefined;
			this.state.recent.unshift(run);
			this.state.recent.length = Math.min(this.state.recent.length, 20);
			this.notify();
		}
	}
}

function sameRepo(a: StoreSnapshot, b: StoreSnapshot, id: string) {
	const repos = a.items.get(id)?.item.repos;
	return repos?.length === 1 && repos[0] === b.items.get(id)?.item.repos[0];
}
