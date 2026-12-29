import { basename } from "node:path";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { BacklogItem } from "../exts/backlog/store.ts";
import { acceptedAt, conversations, pending, type Pending } from "../exts/backlog/threads.ts";
import { type Activity, ancestors, pausedBy, type Run, type View } from "./model.ts";

// Backlog and worker output may contain terminal commands, including OSC clipboard writes.
export const plain = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");

export interface Row {
	key: string;
	id: string;
	label: string;
	taskStatus?: BacklogItem["status"];
	explicitPause?: boolean;
	detail: () => (string | Activity)[];
	parent?: string;
	branch?: boolean;
	question?: Pending;
	run?: Run;
}

function taskContext(view: View, item: BacklogItem, paused: boolean): string {
	const { id, status, assignedTo } = item;
	const active = view.active.find(run => run.id === id);
	const blocker = view.blockers.get(id);
	const error = view.errors.get(id);
	const owner = assignedTo === "bakery" ? undefined : assignedTo ?? "unassigned";
	const queued = !paused && !owner && !active && !blocker && !error && (status === "open" || status === "in_progress");
	return [owner, active && "running", queued && "queued", error && `held: ${error}`, blocker].filter(Boolean).join(" · ");
}

function dollars(cost?: number) {
	return cost === undefined ? "—" : `$${cost.toFixed(3)}`;
}

function taskDetail(view: View, item: BacklogItem, pause: string, context: string, direct?: number, descendants?: number): string[] {
	const state = [item.status, pause, context].filter(Boolean).join(" · ");
	const lines = [`#${item.id} ${item.title}`, state, `Cost: ${dollars(direct)} direct · ${dollars(descendants)} descendants`, item.repos.join(", ")];
	if (item.dependsOn?.length) lines.push(`Depends on: ${item.dependsOn.join(", ")}`);
	for (const d of [...(item.bakery?.deliveries ?? [])].reverse()) {
		lines.push("", `Delivered ${d.at} · ${d.repo}`, [d.branch, d.commit].filter(Boolean).join(" "), d.summary,
			`Validation: ${d.validation}`, d.integration ?? "");
		if (d.cleanup) lines.push(`Cleanup: ${d.cleanup}`);
	}
	for (const point of [...(item.bakery?.checkpoints ?? [])].reverse()) {
		const accepted = acceptedAt(view.snapshot, item.id, point);
		lines.push("", `Checkpoint ${point.at} → ${point.recipient}`, point.commit, accepted ? `Accepted at ${accepted}` : "Published",
			point.summary, `Validation: ${point.validation}`, point.integration);
	}
	const requests = pending(view.snapshot);
	for (const thread of conversations(view.snapshot, item.id)) {
		const request = requests.find(q => q.thread === thread);
		const state = thread.closed ?? (request ? `Awaiting ${request.recipient}` : "No reply owed");
		lines.push("", `Messages · ${thread.participants!.join(" ↔ ")} · ${state}`, thread.id);
		for (const m of thread.messages) lines.push(`${m.at} ${m.author}${m.needsReply ? " (reply requested)" : ""}: ${m.text}`);
	}
	return [...lines, "", item.body];
}

const taskRank = { in_progress: 0, open: 1, done: 2, dropped: 3 };

function compareTasks(a: BacklogItem, b: BacklogItem) {
	return taskRank[a.status] - taskRank[b.status]
		|| (a.status === "in_progress" ? 0 : b.updated.localeCompare(a.updated))
		|| a.id.localeCompare(b.id);
}

export function tasks(view: View, expanded: Set<string>): Row[] {
	const { items } = view.snapshot;
	const children = new Map<string, BacklogItem[]>();
	const descendantCosts = new Map<string, number>();
	const roots: BacklogItem[] = [];
	const running = new Set<string>();
	for (const { id } of view.active) {
		running.add(id);
		const item = items.get(id)?.item;
		if (item) for (const parent of ancestors(view.snapshot, item)) running.add(parent);
	}
	const tracked = (item?: BacklogItem) => item?.assignedTo === "bakery" || !!item?.bakery?.pausedAt;
	for (const { item } of items.values()) {
		if (item.parent) {
			if (!children.has(item.parent)) children.set(item.parent, []);
			children.get(item.parent)!.push(item);
		}
		const cost = view.costs.get(item.id);
		if (cost !== undefined) {
			for (const id of ancestors(view.snapshot, item)) {
				if (id !== item.id) descendantCosts.set(id, (descendantCosts.get(id) ?? 0) + cost);
			}
		}
		if (!tracked(item)) continue;
		let parent = item.parent;
		const seen = new Set<string>();
		while (parent && !seen.has(parent) && !tracked(items.get(parent)?.item)) {
			seen.add(parent);
			parent = items.get(parent)?.item.parent;
		}
		if (!parent || seen.has(parent)) roots.push(item);
	}
	// Promote descendants through hidden parents, skipping entire chains of capped history.
	function visible(group: BacklogItem[], activeOnly = false): BacklogItem[] {
		return group.flatMap(item => !item.bakery?.pausedAt && (item.status === "dropped" || (activeOnly && item.status === "done"))
			? visible(children.get(item.id) ?? [], activeOnly) : [item]);
	}
	const active: BacklogItem[] = [];
	const done: BacklogItem[] = [];
	for (const item of visible(roots)) (item.status === "done" && !item.bakery?.pausedAt ? done : active).push(item);
	done.sort(compareTasks);
	for (const hidden of done.splice(10)) active.push(...visible(children.get(hidden.id) ?? [], true));
	const rows: Row[] = [];
	const visited = new Set<string>();
	function visit(item: BacklogItem, depth: number, parent?: string) {
		const { id } = item;
		if (visited.has(id)) return;
		visited.add(id);
		const descendants = visible(children.get(id) ?? []);
		const branch = descendants.length > 0;
		const open = expanded.has(id);
		const prefix = "  ".repeat(depth) + (branch ? open ? "▾" : "▸" : "·");
		const source = pausedBy(view.snapshot, item);
		let pause = "";
		if (source) {
			pause = running.has(id) ? "Pausing" : "Paused";
			if (source !== id) pause += ` via #${source}`;
		}
		const context = taskContext(view, item, !!source);
		const direct = view.costs.get(id);
		const below = descendantCosts.get(id);
		const total = below === undefined ? direct : (direct ?? 0) + below;
		const label = `${dollars(total).padStart(8)}  ${prefix} #${id}  ` + [pause, item.title, context].filter(Boolean).join(" · ");
		rows.push({ key: id, id, parent, branch, taskStatus: item.status, explicitPause: source === id, label,
			detail: () => taskDetail(view, item, pause, context, direct, below) });
		if (open) for (const child of descendants.sort(compareTasks)) visit(child, depth + 1, id);
	}
	for (const root of active.sort(compareTasks).concat(done)) visit(root, 0);
	for (const [id, error] of view.snapshot.errors) {
		rows.push({ key: id, id, label: `! #${id}  ${error}`, detail: () => [error] });
	}
	for (const [id, reason] of view.snapshot.blocked ?? []) {
		if (visited.has(id) || view.snapshot.errors.has(id)) continue;
		rows.push({ key: id, id, label: `! #${id}  ${reason}`, detail: () => [reason] });
	}
	return rows;
}

export function inbox(view: View): Row[] {
	return view.inbox.filter(q => q.recipient === "human").map(question => {
		const { origin: id, thread } = question;
		const title = view.snapshot.items.get(id)?.item.title ?? "";
		const kind = thread.kind === "guidance_change" ? "! GUIDANCE" : "Question";
		return {
			key: `${id}:${thread.id}`, id, question,
			label: `${kind}  #${id}  ${title} · ${thread.messages.at(-1)?.text ?? ""}`,
			detail: () => [`${kind} · #${id} ${title} · ${thread.id}`,
				...thread.messages.flatMap(m => ["", `${m.author} · ${m.action} · ${m.at}`, m.text])],
		};
	});
}

export function failedRun(view: View, id: string) {
	const latest = view.recent.find(run => run.id === id);
	return latest?.outcome === view.errors.get(id) ? latest : undefined;
}

function padCell(text: string, width: number) {
	return text + " ".repeat(width - visibleWidth(text));
}

export function workers(view: View): Row[] {
	const rows: Row[] = [];
	const runs = [
		...view.active.filter(run => run.session),
		...view.recent.filter(run => run.suspended),
		...view.recent.filter(run => !run.suspended),
	];
	const now = Date.now();
	const entries = runs.map(run => {
		const { started, ended, outcome } = run;
		const seconds = Math.max(0, Math.floor(((run.priorMs ?? 0) + (ended ?? now) - started) / 1000));
		const minutes = Math.floor(seconds / 60);
		const clock = minutes < 60 ? String(minutes) : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
		const elapsed = `${clock}:${String(seconds % 60).padStart(2, "0")}`;
		const cost = run.cost === undefined ? "cost n/a" : `$${run.cost.toFixed(3)}`;
		const status = run.suspended ? "suspended" : outcome ?? "running";
		const repo = plain(basename(view.snapshot.items.get(run.id)?.item.repos[0] ?? "") || "…");
		return { run, elapsed, cost, status, repo, model: plain(run.model ?? "…") };
	});
	const idWidth = Math.max(0, ...runs.map(r => r.id.length), ...Array.from(view.errors.keys(), id => id.length));
	const timeWidth = Math.max("hh:mm:ss".length, ...entries.map(e => e.elapsed.length));
	const statusWidth = "interrupted".length;
	const repoWidth = Math.max(0, ...entries.map(e => visibleWidth(e.repo)));
	const modelWidth = Math.max(0, ...entries.map(e => visibleWidth(e.model)));
	for (const { run, elapsed, cost, status, repo, model } of entries) {
		const { id, started } = run;
		const summary = `#${id} · ${elapsed} · ${status} · ${model} · ${cost}`;
		// Outcomes can be arbitrary errors. Keep the full text in the detail pane.
		const state = stripTerminalSequences(truncateToWidth(plain(status), statusWidth, "…"));
		const label = [
			`#${id.padEnd(idWidth)}`, elapsed.padStart(timeWidth),
			padCell(state, statusWidth), padCell(repo, repoWidth), padCell(model, modelWidth), cost,
		].join(" · ");
		rows.push({ key: run.session ?? `${id}:${started}`, id, label, run,
			detail: () => [view.snapshot.items.get(id)?.item.title ?? "", ...run.activity, "", summary] });
	}
	for (const [id, error] of view.errors) {
		if (!failedRun(view, id)) rows.push({ key: id, id, label: `#${id.padEnd(idWidth)}  ! ${error}`, detail: () => [{ kind: "error", text: error }] });
	}
	return rows;
}
