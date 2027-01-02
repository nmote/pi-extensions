import { loadGuidance, saveGuidance } from "../exts/backlog/guidance.ts";
import { confirmPR } from "../exts/backlog/supervision.ts";
import { mutateTask } from "../exts/backlog/task.ts";
import { respond } from "../exts/backlog/threads.ts";
import type { Command, Display, DisplayRow, Frame, Interest, PRSelection } from "./display.ts";
import { type App, assigned, isExecutionRoot, warningBanner } from "./model.ts";
import { addPolicy } from "./policy.ts";
import { canAccept, confirmation, type PRAction, prRows, type PRTarget } from "./prs.ts";
import { failedRun, inbox, type Row, tasks, workers } from "./views.ts";

// Session keys survive resumes; dispatch and GitHub lookup identities must not.
let sequence = 0;
const identities = new WeakMap<object, number>();
function identity(value?: object) {
	if (!value) return;
	if (!identities.has(value)) identities.set(value, ++sequence);
	return identities.get(value)!;
}

function prSelection(target: PRTarget, stale: boolean): PRSelection {
	const { entry, displayed, authority } = target;
	function option(action: PRAction) {
		try { return confirmation(target, action, stale); }
		catch (error) { return error instanceof Error ? error.message : String(error); }
	}
	return {
		scope: { id: entry.id, url: entry.url, generation: identity(entry)!, displayed },
		autonomous: authority.autonomous, canAccept: canAccept(target),
		options: { ready: option("ready"), merge: option("merge"), grant: option("grant"), revoke: option("revoke"), accept: option("accept") },
	};
}

export class DashboardModel implements Display {
	constructor(private app: App) {}

	frame({ tab, key, expanded }: Interest): Frame {
		const view = this.app.view();
		const { refreshing, refreshed, error, cooldown, authFailed, entries } = this.app.prs;
		const counts = { Tasks: 0, Inbox: view.inbox.length, Workers: view.active.length };
		for (const { item } of view.snapshot.items.values()) {
			if (assigned(item, view.fresh) && isExecutionRoot(view.snapshot, item)) counts.Tasks++;
		}
		const rows: (Row & { pr?: PRTarget })[] = tab === "Tasks" ? tasks(view, new Set(expanded))
			: tab === "Inbox" ? inbox(view) : tab === "PRs" ? prRows(view, entries) : workers(view);
		const selected = rows.find(row => row.key === key) ?? rows[0];
		const { run, pr } = selected ?? {};
		return {
			counts, requests: view.inbox.some(q => q.thread.kind === "guidance_change"), active: view.active.map(run => run.id),
			remaining: view.active.length + view.survivors.size, globalPaused: view.globalPaused, missingPolicies: view.missingPolicies,
			warning: warningBanner(view), notice: view.notice,
			monitor: { refreshing, refreshed, error, cooldown, authFailed, failed: entries.filter(entry => entry.error).length },
			rows: rows.map(({ id, key, label, taskStatus, explicitPause, parent, branch, question, run }): DisplayRow => {
				const row: DisplayRow = { id, key, label, taskStatus, parent, branch };
				if (explicitPause) row.pausedAt = view.snapshot.items.get(id)?.item.bakery?.pausedAt;
				if (question) row.question = { thread: question.thread.id, version: question.thread.messages.length };
				if (tab === "Workers" || (tab === "Tasks" && view.errors.has(id))) {
					const latest = failedRun(view, id);
					row.worker = { id, dispatch: identity(tab === "Tasks" ? latest : run), error: view.errors.get(id),
						failure: view.errorVersions?.get(id), active: !!run && view.active.includes(run),
						latest: !view.active.some(r => r.id === id) && (tab === "Tasks" || latest === run) };
				}
				return row;
			}),
			selected: selected && { key: selected.key, detail: selected.detail(),
				run: run && { discarded: run.discarded, backgroundTasks: run.backgroundTasks },
				pr: pr && prSelection(pr, refreshing || !!error) },
		};
	}

	async command(command: Command) {
		const { app } = this;
		const view = app.view();
		if (view.stopping) throw new Error("Bakery is stopping");
		switch (command.kind) {
			case "pauseAll":
				if (view.globalPaused !== command.paused) app.toggleGlobalPause();
				return;
			case "pause": return app.setPaused(command.id, command.expected === null, command.expected);
			case "policy":
				if (!view.missingPolicies.has(command.repo)) throw new Error("Policy request changed");
				return addPolicy(command.repo, command.choice);
			case "guidance": return loadGuidance(app.store, command.id);
			case "save": return saveGuidance(app.store, command.sources, command.text, new AbortController().signal);
			case "reply": return mutateTask(app.store, command.id, (_, snapshot) => {
				respond(snapshot, command.id, command.thread, command.version, "human", "answer", command.text);
			});
			case "refresh": void app.prs.refresh(); return;
			case "confirm": {
				const { id, url, generation, displayed } = command.scope;
				const { action } = command;
				const revoke = action === "revoke" || (action === "ready" && displayed?.ready) || (action === "merge" && displayed?.merge);
				return confirmPR(app.store, id, url, displayed, action, () => {
					const { refreshing, error, entries } = app.prs;
					const entry = entries.find(entry => entry.id === id && entry.url === url);
					if (!revoke && (refreshing || error || entry?.error || identity(entry) !== generation)) {
						throw new Error("Stale or unknown target. Reload GitHub before granting permission.");
					}
				});
			}
			case "worker": {
				const { id, dispatch, failure, error } = command.target;
				const active = view.active.find(run => run.id === id);
				if (command.action === "Interrupt") {
					if (!active || identity(active) !== dispatch) throw new Error(`Cannot interrupt #${id}: selected run is not active.`);
					return app.interrupt(id);
				}
				if (!view.errors.has(id)) throw new Error(`Cannot retry #${id}: no pending error.`);
				if (active || identity(failedRun(view, id)) !== dispatch) throw new Error(`Cannot retry #${id}: selected run is not the latest failed run.`);
				if (view.errors.get(id) !== error || view.errorVersions?.get(id) !== failure) throw new Error(`Cannot retry #${id}: error changed.`);
				return app.retry(id);
			}
		}
	}
}
