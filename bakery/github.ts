import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import type { PullRequest } from "../exts/backlog/threads.ts";

const info = "totalCount pageInfo { hasNextPage endCursor }";
const body = "id updatedAt body";
const pages = {
	reviewThreads: `reviewThreads(first:50, after:$cursor) { ${info} nodes {
		id isResolved comments(first:10) { ${info} nodes { ${body} } }
	} }`,
	comments: `comments(first:100, after:$cursor) { ${info} nodes { ${body} } }`,
	reviews: `reviews(first:100, after:$cursor) { ${info} nodes { ${body} state } }`,
	commits: `commits(last:1) { nodes { commit { oid statusCheckRollup {
		state contexts(first:100, after:$cursor) { ${info} nodes {
			__typename
			... on CheckRun { id name status conclusion startedAt completedAt checkSuite { id workflowRun { id } } }
			... on StatusContext { id context state createdAt }
		} }
	} } } }`,
	baseRef: `baseRef {
		branchProtectionRule { requiresApprovingReviews requiredApprovingReviewCount requiresCodeOwnerReviews requireLastPushApproval }
		refUpdateRule { __typename }
		rules(first:100, after:$cursor) { ${info} nodes { type parameters { ... on PullRequestParameters {
			requiredApprovingReviewCount requireCodeOwnerReview requireLastPushApproval requiredReviewers { filePatterns }
		} } } }
	}`,
};
const initial = `state title updatedAt isDraft reviewDecision mergeable mergeQueueEntry { state }
	${Object.values(pages).join("\n")}`;
type Page = keyof typeof pages | "replies";
export type FetchPage = (ref: PullRequest, signal: AbortSignal, cursor?: string, page?: Page, thread?: string) => Promise<string>;

export class GitHubLimit extends Error {
	readonly kind: "primary" | "secondary";
	readonly until?: number;
	constructor(kind: "primary" | "secondary", until?: number) {
		super(`GitHub ${kind} rate limit`);
		this.kind = kind;
		this.until = until;
	}
}

export class GitHubAuth extends Error {
	constructor() { super("GitHub authentication required"); }
}

function checkErrors(result: any, status = 200, headers = new Headers(), onLimit?: (limit: GitHubLimit) => void) {
	const errors = Array.isArray(result?.errors) ? result.errors : [];
	const messages = [result?.message, ...errors.map((error: any) => error?.message)].join("\n");
	if (status === 401 || /bad credentials|requires authentication/i.test(messages)
		|| errors.some((error: any) => error?.type === "UNAUTHENTICATED" || error?.extensions?.code === "UNAUTHENTICATED")) throw new GitHubAuth();
	const exhausted = headers.get("x-ratelimit-remaining") === "0";
	const reset = Number(headers.get("x-ratelimit-reset")) * 1000;
	const primary = new GitHubLimit("primary", reset > 0 && Number.isFinite(reset) ? reset : undefined);
	// The last successful request can exhaust quota, even alongside a secondary limit.
	if (exhausted) onLimit?.(primary);
	const retry = headers.get("retry-after");
	const limited = status === 429 || /rate limit/i.test(messages)
		|| errors.some((error: any) => error?.type === "RATE_LIMITED" || error?.extensions?.code === "RATE_LIMITED");
	const secondary = /secondary rate limit|abuse detection/i.test(messages)
		|| (!exhausted && status === 429) || (retry !== null && (status === 403 || limited));
	if (secondary) {
		const until = retry && /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry ?? "");
		throw new GitHubLimit("secondary", Number.isFinite(until) ? until : undefined);
	}
	if (limited || exhausted && status >= 400) throw primary;
}

const execute = promisify(execFile);
async function request(args: string[], signal: AbortSignal, onLimit: (limit: GitHubLimit) => void) {
	let stdout: string, failure: Error | undefined;
	try {
		({ stdout } = await execute("gh", ["api", "--include", "--hostname", "github.com", "graphql", ...args],
			{ signal, timeout: 30000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: "1" } }));
	} catch (error) {
		signal.throwIfAborted();
		if (!(error instanceof Error) || !("stdout" in error) || typeof error.stdout !== "string") throw error;
		if ("code" in error && error.code === 4 || "stderr" in error && /gh auth login|bad credentials|HTTP 401/i.test(String(error.stderr))) throw new GitHubAuth();
		// gh exits nonzero for GraphQL errors even when other fields succeeded.
		failure = error;
		stdout = error.stdout;
	}
	const match = /^HTTP\/\S+ (\d{3})[^\n]*\n((?:[^\r\n]+\r?\n)*)\r?\n/i.exec(stdout);
	const status = match ? Number(match[1]) : 200;
	const headers = new Headers();
	for (const line of match?.[2].split(/\r?\n/) ?? []) {
		const colon = line.indexOf(":");
		if (colon > 0) headers.set(line.slice(0, colon), line.slice(colon + 1));
	}
	const body = stdout.slice(match?.[0].length ?? 0);
	let result;
	try { result = JSON.parse(body); } catch { /* HTTP failures may lack a JSON body. */ }
	checkErrors(result, status, headers, onLimit);
	if (status >= 400 || failure && !result?.errors?.length) throw failure ?? new Error(`GitHub HTTP ${status}`);
	return body;
}

export function githubPage(onLimit: (limit: GitHubLimit) => void): FetchPage {
	return ({ repository, number }, signal, cursor, page, thread) => {
		const [owner, name] = repository.split("/");
		const query = `query($owner:String!, $name:String!, $number:Int!, $cursor:String${thread ? ", $thread:ID!" : ""}) {
			repository(owner:$owner, name:$name) { pullRequest(number:$number) {
				headRefOid headRefName baseRefName
				${page === "replies" ? "" : page ? pages[page] : initial}
			} }
			${thread ? `node(id:$thread) { ... on PullRequestReviewThread { id ${pages.comments} } }` : ""}
		}`;
		return request(["-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`,
			...cursor ? ["-f", `cursor=${cursor}`] : [], ...thread ? ["-f", `thread=${thread}`] : []], signal, onLimit);
	};
}

export interface Status {
	title: string;
	updatedAt: string;
	isDraft: boolean;
	ci: string;
	review: string;
	mergeable: string;
	threads?: number;
	fetched: number;
	state: "OPEN" | "CLOSED" | "MERGED";
	head: string;
	headRef: string;
	target: string;
	approvalsSatisfied: boolean;
	error?: string;
	queued?: boolean;
	queueFailed?: boolean;
	feedback?: string;
	ciSettled?: string;
	decision?: string;
	conflict?: boolean;
}

function present(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function hash(parts: string[]) {
	return createHash("sha256").update(JSON.stringify(parts.sort())).digest("hex");
}

function rollup(pr: any) {
	const commit = pr.commits?.nodes?.[0]?.commit;
	if (commit?.oid !== pr.headRefOid) throw new Error("Missing or mismatched commit");
	return commit.statusCheckRollup;
}

function settled(head: string, contexts: any[]) {
	// A status replaces its predecessor. Same-name jobs can run in parallel:
	// only retire checks known to have finished before a later attempt.
	const attempts = contexts.map(node => {
		if (!present(node?.id)) throw new Error("Missing context");
		if (node.__typename === "StatusContext" && present(node.context) && Number.isFinite(Date.parse(node.createdAt))) {
			return { key: JSON.stringify(["status", node.context]), time: Date.parse(node.createdAt), end: Date.parse(node.createdAt),
				done: ["ERROR", "FAILURE", "SUCCESS"].includes(node.state), result: [node.id, node.state, node.createdAt] };
		}
		const suite = node.checkSuite;
		if (node.__typename !== "CheckRun" || !present(node.name) || !present(suite?.id) || !present(node.status)) throw new Error("Missing check run");
		return { key: JSON.stringify(["check", suite.workflowRun?.id ?? suite.id, node.name]), time: Date.parse(node.startedAt),
			end: node.status === "COMPLETED" ? Date.parse(node.completedAt) : NaN,
			done: node.status === "COMPLETED" && present(node.conclusion), result: [node.id, node.conclusion, node.startedAt, node.completedAt] };
	});
	const latest = new Map<string, number>();
	for (const { key, time } of attempts) if (Number.isFinite(time)) latest.set(key, Math.max(latest.get(key) ?? -Infinity, time));
	const current = attempts.filter(({ key, time, end }) => {
		const last = latest.get(key);
		return last === undefined || !(time < last && end <= last);
	});
	if (current.length && current.every(attempt => attempt.done)) return hash(current.map(({ key, result }) => JSON.stringify([head, key, result])));
}

export async function lookup(ref: PullRequest, fetch: FetchPage, signal: AbortSignal): Promise<Status> {
	const errors = new Set<string>();
	async function read(cursor?: string, page?: Page, thread?: string) {
		signal.throwIfAborted();
		const result = JSON.parse(await fetch(ref, signal, cursor, page, thread));
		signal.throwIfAborted();
		if (result.errors?.length || result.message) checkErrors(result);
		const pr = result.data?.repository?.pullRequest;
		for (const { path, message } of result.errors ?? []) {
			if (page || !pr || path?.[0] !== "repository" || path[1] !== "pullRequest" || !path[2]) throw new Error(message);
			delete pr[path[2]];
			errors.add(`Failed: ${path[2]}`);
		}
		if (!pr) throw new Error("Missing GitHub PR data");
		return { pr, node: result.data.node };
	}
	const { pr } = await read();
	const { state, title, updatedAt, isDraft, headRefOid: head, headRefName: headRef, baseRefName: target, reviewDecision, mergeQueueEntry } = pr;
	if (!["OPEN", "CLOSED", "MERGED"].includes(state) || typeof title !== "string" || !present(updatedAt) || !Number.isFinite(Date.parse(updatedAt))
		|| typeof isDraft !== "boolean" || !present(head) || !present(headRef) || !present(target)) throw new Error("Missing GitHub PR data");
	const status: Status = { state, title, updatedAt, isDraft, head, headRef, target, fetched: Date.now(), ci: "unknown", review: "unknown",
		mergeable: "unknown", approvalsSatisfied: reviewDecision === "APPROVED" };
	if (mergeQueueEntry === null || ["AWAITING_CHECKS", "LOCKED", "MERGEABLE", "QUEUED", "UNMERGEABLE"].includes(mergeQueueEntry?.state)) {
		status.queued = mergeQueueEntry !== null;
		status.queueFailed = mergeQueueEntry?.state === "UNMERGEABLE";
	}
	if (state !== "OPEN") return status;
	if (pr.mergeable === "CONFLICTING" || pr.mergeable === "MERGEABLE") {
		status.mergeable = pr.mergeable.toLowerCase();
		status.conflict = pr.mergeable === "CONFLICTING";
	}
	if ([null, "APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"].includes(reviewDecision)) {
		status.decision = reviewDecision ?? "NONE";
		status.review = reviewDecision === "APPROVED" ? "approved" : reviewDecision === "CHANGES_REQUESTED" ? "changes requested" : "waiting";
	}

	const changed = new Error("PR revision changed during refresh");
	async function collect(page: Page, thread?: any) {
		const nodes: any[] = [];
		const seen = new Set<string>();
		const ids = new Set<string>();
		let current = pr, node = thread;
		let total: number | undefined;
		for (;;) {
			const connection = page === "replies" ? node?.comments : page === "commits" ? rollup(current)?.contexts
				: page === "baseRef" ? current.baseRef?.rules : current[page];
			const { pageInfo, totalCount } = connection ?? {};
			if (!Array.isArray(connection?.nodes) || typeof pageInfo?.hasNextPage !== "boolean") throw new Error("Missing connection");
			if (!Number.isSafeInteger(totalCount) || totalCount < 0) throw new Error("Missing count");
			total ??= totalCount;
			for (const entry of connection.nodes) {
				if (page !== "baseRef") {
					if (!present(entry?.id) || ids.has(entry.id)) throw new Error("Missing or repeated identity");
					ids.add(entry.id);
				}
				nodes.push(entry);
			}
			if (totalCount !== total || nodes.length > totalCount || (!pageInfo.hasNextPage && nodes.length !== total)) throw new Error("Incomplete page");
			if (!pageInfo.hasNextPage) return nodes;
			const cursor = pageInfo.endCursor;
			if (!present(cursor) || seen.has(cursor)) throw new Error("Invalid cursor");
			seen.add(cursor);
			({ pr: current, node } = await read(cursor, page, thread?.id));
			if (current.headRefOid !== head || current.headRefName !== headRef || current.baseRefName !== target) throw changed;
			if (thread && node?.id !== thread.id) throw new Error("Missing thread");
		}
	}
	async function partial(category: string, load: () => Promise<void>) {
		try { await load(); } catch (error) {
			signal.throwIfAborted();
			if (error === changed || error instanceof GitHubLimit || error instanceof GitHubAuth) throw error;
			errors.add(`Incomplete ${category}`);
		}
	}
	if (reviewDecision === null) await partial("review requirements", async () => {
		const rules = await collect("baseRef");
		const { branchProtectionRule: classic, refUpdateRule: viewer } = pr.baseRef;
		// Classic protections may be hidden from non-admins. A null decision
		// alone doesn't establish zero required reviews.
		const noProtection = classic === null ? viewer === null : classic?.requiresApprovingReviews === false
			|| classic?.requiredApprovingReviewCount === 0 && classic.requiresCodeOwnerReviews === false && classic.requireLastPushApproval === false;
		status.approvalsSatisfied = noProtection && rules.every(({ type, parameters: p }) => {
			if (type !== "PULL_REQUEST") return present(type);
			return p?.requiredApprovingReviewCount === 0 && p.requireCodeOwnerReview === false && p.requireLastPushApproval === false
				&& (p.requiredReviewers === null || p.requiredReviewers?.length === 0);
		});
	});
	await partial("CI", async () => {
		const checks = rollup(pr);
		if (checks === null) return;
		if (!present(checks?.state)) throw new Error("Missing CI state");
		status.ci = checks.state.toLowerCase();
		const digest = settled(head, await collect("commits"));
		if (digest) status.ciSettled = digest;
	});
	await partial("feedback", async () => {
		const parts: string[] = [];
		function add(group: string, comments: any[]) {
			for (const { id, updatedAt, body, state } of comments) {
				if (!present(id) || !present(updatedAt) || typeof body !== "string" || group === "reviews" && !present(state)) throw new Error("Missing comment");
				parts.push(JSON.stringify([group, id, updatedAt, body, state]));
			}
		}
		const threads = await collect("reviewThreads");
		for (const thread of threads) {
			if (!present(thread.id) || typeof thread.isResolved !== "boolean") throw new Error("Missing thread");
			parts.push(JSON.stringify([thread.id, thread.isResolved]));
			add(thread.id, await collect("replies", thread));
		}
		status.threads = threads.filter(thread => !thread.isResolved).length;
		add("reviews", await collect("reviews"));
		add("comments", await collect("comments"));
		status.feedback = hash(parts);
	});
	if (errors.size) status.error = [...errors].join("; ");
	return status;
}
