import type { BacklogStore, StoreSnapshot } from "../exts/backlog/store.ts";
import { getPR, holdDetails, mergeHeld, permissions, type Supervision } from "../exts/backlog/supervision.ts";
import type { PullRequest } from "../exts/backlog/threads.ts";
import type { Status } from "./github.ts";
import { assigned, pausedBy, type View } from "./model.ts";
import { persistRefresh } from "./pr-refresh.ts";
import { plain, type Row } from "./views.ts";

export interface Entry extends PullRequest {
	id: string;
	status?: Status;
	error?: string;
}

export type Lookup = (ref: PullRequest, signal: AbortSignal) => Promise<Status>;

export function outstanding(snapshot: StoreSnapshot) {
	const pending: Entry[] = [];
	for (const { item } of snapshot.items.values()) {
		if (item.assignedTo !== "bakery" || item.status === "done" || item.status === "dropped") continue;
		for (const ref of item.bakery?.pullRequests ?? []) {
			if (getPR(item, ref.url)?.observed?.state !== "MERGED") pending.push({ ...ref, id: item.id });
		}
	}
	return pending;
}

export async function refreshPRs(store: BacklogStore, snapshot: StoreSnapshot, pending: Entry[], previous: Entry[], signal: AbortSignal, fetch: Lookup) {
	const prior = new Map(previous.map(entry => [entry.url, entry.status]));
	const entries: Entry[] = [];
	const results: { id: string; url: string; status: Status }[] = [];
	async function worker() {
		while (!signal.aborted) {
			const entry = pending.pop();
			if (!entry) return;
			try {
				const status = entry.status = await fetch(entry, signal);
				results.push({ id: entry.id, url: entry.url, status });
				entry.error = status.error;
			} catch (error) {
				const message = error instanceof Error && "stderr" in error && error.stderr ? String(error.stderr) : String(error);
				entry.error = plain(message).slice(0, 300) || "Lookup failed";
				entry.status = prior.get(entry.url);
			}
			entries.push(entry);
		}
	}
	await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
	if (!signal.aborted) await persistRefresh(store, { snapshot }, results, signal);
	return entries.filter(entry => entry.error || entry.status?.state === "OPEN")
		.sort((a, b) => (b.status ? Date.parse(b.status.updatedAt) : -Infinity) - (a.status ? Date.parse(a.status.updatedAt) : -Infinity)
			|| a.repository.localeCompare(b.repository) || a.number - b.number);
}

export function age(time: number) {
	const seconds = Math.max(0, Math.floor((Date.now() - time) / 1000));
	return seconds < 60 ? `${seconds}s ago` : `${Math.floor(seconds / 60)}m ago`;
}

function workerStatus(view: View, id: string) {
	const item = view.snapshot.items.get(id)?.item;
	const paused = view.globalPaused || (item && pausedBy(view.snapshot, item));
	if (view.active.some(run => run.id === id)) return paused ? "pausing" : "running";
	if (view.errors.has(id)) return "error";
	if (paused) return "paused";
	if (view.recent.some(run => run.id === id && run.suspended)) return "suspended";
	if (view.blockers.has(id)) return "blocked";
	return assigned(item, view.fresh) ? "queued" : "idle";
}

export interface PRTarget {
	entry: Entry;
	displayed?: Supervision;
	authority: ReturnType<typeof permissions>;
}

export type PRAction = "ready" | "merge" | "grant" | "revoke" | "accept";

export function canAccept({ authority, displayed }: PRTarget) {
	return authority.autonomous && !!authority.hold && !!displayed?.binding && displayed.observed?.state === "OPEN";
}

export function confirmation(selection: PRTarget, action: PRAction, stale: boolean) {
	const { entry, displayed, authority } = selection;
	if (authority.autonomous ? action !== "accept" || !canAccept(selection) : action === "accept") {
		throw new Error("Action unavailable for this PR.");
	}
	const { repository, number, id, status } = entry;
	const revoke = action === "ready" ? displayed?.ready : action === "merge" ? !!displayed?.merge : action === "revoke";
	const target = displayed?.observed?.target;
	if (!revoke && (stale || entry.error || !target || displayed?.observed?.state !== "OPEN" || status?.target !== target)) {
		throw new Error("Stale or unknown target. Reload GitHub before granting permission.");
	}
	if (action === "accept") return [
		`Accept ${target} as the autonomous merge destination for ${repository}#${number}?`,
		`Owner #${id} · replaces ${displayed?.binding?.target ?? "unknown"} and any pending stack transfer.`,
		"Bakery may merge or enqueue once eligible.",
	];
	const scope: string[] = [];
	let permission: string;
	if (action === "ready") permission = "mark ready";
	else if (action === "merge") {
		permission = `merge into ${displayed?.merge ?? target}`;
		const edge = displayed?.prerequisite;
		if (edge) scope.push(`Including retarget to ${edge.destination} after verified merge of ${edge.url}`);
	} else {
		const batch = displayed?.feedback?.filter(item => !!item.granted === revoke);
		if (!batch?.length) throw new Error(revoke ? "No granted feedback." : "No pending feedback.");
		permission = `act on ${batch.length} ${revoke ? "granted" : "pending"} feedback request${batch.length === 1 ? "" : "s"}`;
		for (const item of batch) scope.push(`@${item.author} · ${item.url}`, `Version: ${JSON.stringify(item.version)}`, ...item.thread ? [`Thread: ${item.thread}`] : []);
	}
	return [`${revoke ? "Revoke" : "Grant"} permission to ${permission}?`, `${repository}#${number} · owner #${id} · target ${target ?? "unknown"}`,
		...scope, revoke ? "Only future actions stop. Dequeue may be delayed or race with merge." : "Based on this snapshot. GitHub changes may be unseen until reload."];
}

export function prRows(view: View, entries: Entry[]): (Row & { pr: PRTarget })[] {
	return entries.flatMap(entry => {
		const { id, repository, number, url, status, error } = entry;
		const item = view.snapshot.items.get(id)?.item;
		if (!item?.bakery?.pullRequests?.some(ref => ref.url === url)) return [];
		const displayed = getPR(item, url);
		const authority = permissions(item, url);
		const { autonomous } = authority;
		const hold = autonomous && authority.hold;
		const feedback = displayed?.feedback ?? [];
		const pending = feedback.filter(item => !item.granted).length;
		const granted = feedback.length - pending;
		const ready = displayed?.ready ? "✓" : status?.isDraft ? "!" : "–";
		const merge = mergeHeld(displayed) ? "held" : displayed?.merge ? "✓" : status?.approvalsSatisfied && !status.isDraft ? "!" : "–";
		const counts = feedback.length ? `F!${pending}/✓${granted}` : "F–";
		const worker = workerStatus(view, id);
		const state = status ? status.isDraft ? "draft" : "ready" : "unknown";
		const title = status?.title ?? "Lookup failed";
		const flag = error ? status ? "STALE " : "FAILED " : "";
		const badge = autonomous ? `AUTONOMOUS${hold ? " ! TARGET HOLD" : ""}` : `R${ready} M${merge} ${counts}`;
		const reason = hold === "unexpected" ? "Unexpected target" : hold === "unverified" ? "Prerequisite merge unverified" : "Unknown destination";
		return { key: url, id, pr: { entry, displayed, authority },
			label: `${flag}#${number} ${state} ${badge}${displayed?.mergeHold ? " MERGE HOLD" : ""} CI:${status?.ci ?? "?"} ${status?.review ?? "?"} T:${status?.threads ?? "?"} #${id} ${worker} · ${title}`,
			detail: () => [
				`${autonomous ? "AUTONOMOUS · " : ""}${repository}#${number} · ${state} · ${title}`, url,
				...error ? [`${flag}· ${error}`] : [],
				...autonomous ? [
					`Intended: ${displayed?.binding?.target ?? "unknown"} · Current: ${status?.target ?? "unknown"}`,
					...hold ? [`${reason}. Merge suspended.`] : [],
				] : [
					`Target: ${status?.target ?? "unknown"} · a ready ${ready} · m merge ${merge}${displayed?.merge ? ` into ${displayed.merge}` : ""} · ! requested / ✓ granted`,
					...mergeHeld(displayed) ? ["Merge held pending prerequisite verification. Revoke to request fresh signoff."] : [],
					`Feedback: f grant ${pending} pending · x revoke ${granted} granted (inspect before confirming)`,
				],
				...holdDetails(displayed?.mergeHold),
				...displayed?.deadline ? [`Stack CI deadline: ${new Date(displayed.deadline).toISOString()}`] : [],
				`CI: ${status?.ci ?? "unknown"} · Review: ${status?.review ?? "unknown"} · Unresolved threads: ${status?.threads ?? "unknown"}`,
				`Mergeability: ${status?.mergeable ?? "unknown"}${status?.queued ? " · queued for merge" : ""}`,
				...status ? [`Updated: ${status.updatedAt} · Fetched ${age(status.fetched)}`] : [],
				`Owner: #${id} ${item?.title ?? ""} · Worker: ${worker}`,
				`Ask an interactive Pi agent to send steering to #${id}.`,
			] };
	});
}
