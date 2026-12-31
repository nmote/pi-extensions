import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PullRequest } from "../exts/backlog/threads.ts";
import { assigned, pausedBy, type View } from "./model.ts";
import { plain, type Row } from "./views.ts";

const query = `query($owner:String!, $name:String!, $number:Int!, $cursor:String) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) {
      state title updatedAt isDraft reviewDecision mergeable
      commits(last:1) { nodes { commit { statusCheckRollup { state } } } }
      reviewThreads(first:100, after:$cursor) {
        nodes { isResolved }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

const execute = promisify(execFile);
export type FetchPage = (ref: PullRequest, signal: AbortSignal, cursor?: string) => Promise<string>;
export const github: FetchPage = async ({ repository, number }, signal, cursor) => {
	const [owner, name] = repository.split("/");
	const { stdout } = await execute("gh", ["api", "--hostname", "github.com", "graphql", "-f", `query=${query}`,
		"-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`, ...cursor ? ["-f", `cursor=${cursor}`] : []],
		{ signal, timeout: 30000, env: { ...process.env, GH_PROMPT_DISABLED: "1" } });
	return stdout;
};

interface Status {
	title: string;
	updatedAt: string;
	isDraft: boolean;
	ci: string;
	review: string;
	mergeable: string;
	threads: number;
	fetched: number;
}

export interface Entry extends PullRequest {
	id: string;
	status?: Status;
	error?: string;
}

async function lookup(ref: PullRequest, fetch: FetchPage, signal: AbortSignal): Promise<Status | undefined> {
	let cursor: string | undefined;
	let threads = 0;
	for (;;) {
		const result = JSON.parse(await fetch(ref, signal, cursor));
		const pr = result.data?.repository?.pullRequest;
		if (pr?.state === "CLOSED" || pr?.state === "MERGED") return;
		if (result.errors?.length) throw new Error(result.errors[0].message);
		if (pr?.state !== "OPEN" || typeof pr.title !== "string" || typeof pr.updatedAt !== "string" || !Number.isFinite(Date.parse(pr.updatedAt)) || typeof pr.isDraft !== "boolean") {
			throw new Error("Missing GitHub PR data");
		}
		const { nodes, pageInfo } = pr.reviewThreads ?? {};
		if (!Array.isArray(nodes) || typeof pageInfo?.hasNextPage !== "boolean") throw new Error("Incomplete review threads");
		for (const node of nodes) {
			if (typeof node?.isResolved !== "boolean") throw new Error("Incomplete review thread");
			if (!node.isResolved) threads++;
		}
		if (pageInfo.hasNextPage) {
			if (!pageInfo.endCursor || cursor === pageInfo.endCursor) throw new Error("Missing review thread cursor");
			cursor = pageInfo.endCursor;
			continue;
		}
		const review = pr.reviewDecision === "APPROVED" ? "approved" : pr.reviewDecision === "CHANGES_REQUESTED" ? "changes requested"
			: pr.reviewDecision === "REVIEW_REQUIRED" || pr.reviewDecision === null ? "waiting" : "unknown";
		return { title: pr.title, updatedAt: pr.updatedAt, isDraft: pr.isDraft, review, threads, fetched: Date.now(),
			ci: pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state?.toLowerCase() ?? "unknown",
			mergeable: pr.mergeable?.toLowerCase() ?? "unknown" };
	}
}

export async function refreshPRs(view: View, previous: Entry[], fetch: FetchPage, signal: AbortSignal) {
	const prior = new Map(previous.map(entry => [entry.url, entry.status]));
	const pending: Entry[] = [];
	for (const { item } of view.snapshot.items.values()) {
		if (item.assignedTo !== "bakery" || item.status === "done" || item.status === "dropped") continue;
		for (const ref of item.bakery?.pullRequests ?? []) pending.push({ ...ref, id: item.id });
	}
	const entries: Entry[] = [];
	async function worker() {
		while (!signal.aborted) {
			const entry = pending.pop();
			if (!entry) return;
			try {
				entry.status = await lookup(entry, fetch, signal);
				if (!entry.status) continue;
			} catch (error) {
				const message = error instanceof Error && "stderr" in error && error.stderr ? String(error.stderr) : String(error);
				entry.error = plain(message).slice(0, 300) || "Lookup failed";
				entry.status = prior.get(entry.url);
			}
			entries.push(entry);
		}
	}
	await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
	return entries.sort((a, b) => (b.status ? Date.parse(b.status.updatedAt) : -Infinity) - (a.status ? Date.parse(a.status.updatedAt) : -Infinity)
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

export function prRows(view: View, entries: Entry[]): Row[] {
	return entries.map(({ id, repository, number, url, status, error }) => {
		const worker = workerStatus(view, id);
		const state = status ? status.isDraft ? "draft" : "ready" : "unknown";
		const title = status?.title ?? "Lookup failed";
		const flag = error ? status ? "STALE " : "FAILED " : "";
		return { key: url, id,
			label: `${flag}#${number} ${state} CI:${status?.ci ?? "?"} ${status?.review ?? "?"} T:${status?.threads ?? "?"} #${id} ${worker} · ${title}`,
			detail: () => [
				`${repository}#${number} · ${state} · ${title}`, url,
				...error ? [`${flag}· ${error}`] : [],
				`CI: ${status?.ci ?? "unknown"} · Review: ${status?.review ?? "unknown"} · Unresolved threads: ${status?.threads ?? "unknown"}`,
				`Mergeability: ${status?.mergeable ?? "unknown"}`,
				...status ? [`Updated: ${status.updatedAt} · Fetched ${age(status.fetched)}`] : [],
				`Owner: #${id} ${view.snapshot.items.get(id)?.item.title ?? ""} · Worker: ${worker}`,
				`Ask an interactive Pi agent to send steering to #${id}.`,
			] };
	});
}
