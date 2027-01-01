import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubAuth, GitHubLimit, githubPage, lookup, type FetchPage } from "./github.ts";

const ref = { repository: "org/project", number: 7, url: "https://github.com/org/project/pull/7" };
const signal = new AbortController().signal;
const now = "2026-12-11T00:00:00Z", later = "2026-12-11T01:00:00Z";
const page = (nodes: unknown[] = [], endCursor?: string, totalCount = nodes.length + (endCursor ? 1 : 0)) => ({ nodes, totalCount, pageInfo: { hasNextPage: !!endCursor, endCursor } });
const commits = (contexts: ReturnType<typeof page>, oid = "abc") => ({ nodes: [{ commit: { oid, statusCheckRollup: { state: "FAILURE", contexts } } }] });
const pr = {
	state: "OPEN", title: "Patch", updatedAt: now, isDraft: false, headRefName: "patch", baseRefName: "main", headRefOid: "abc",
	mergeable: "UNKNOWN", reviewDecision: null, mergeQueueEntry: null, baseRef: { branchProtectionRule: null, refUpdateRule: null, rules: page() },
	comments: page(), reviews: page(), reviewThreads: page(), commits: commits(page()),
};
const response = (fields: object, node?: object, errors?: object[]) => JSON.stringify({ data: { repository: { pullRequest: { ...pr, ...fields } }, node }, errors });
const once = (fields: object) => lookup(ref, async () => response(fields), signal);

{
	const limited = response({}, undefined, [{ type: "RATE_LIMITED", path: ["repository", "pullRequest", "comments"] }]);
	await assert.rejects(lookup(ref, async () => limited, signal), GitHubLimit);
	await assert.rejects(lookup(ref, async (_, __, cursor) => cursor ? limited : response({ comments: page([], "next") }), signal), GitHubLimit);
	await assert.rejects(lookup(ref, async (_, __, cursor) => {
		if (cursor) throw new GitHubAuth();
		return response({ reviews: page([], "next") });
	}, signal), GitHubAuth);

	const dir = mkdtempSync(join(tmpdir(), "bakery-gh-"));
	const path = process.env.PATH;
	const limits: GitHubLimit[] = [];
	const fetch = githubPage(limit => limits.push(limit));
	function simulate(stdout: string, exit = 1) {
		writeFileSync(join(dir, "gh"), `#!/bin/sh
[ "$1" = api ] && [ "$2" = --include ] || exit 2
printf '%s' '${stdout}'
exit ${exit}
`, { mode: 0o755 });
		return lookup(ref, fetch, signal);
	}
	try {
		process.env.PATH = dir;
		const headers = "X-RateLimit-Remaining: 0\r\nx-ratelimit-reset: 2000000000\r\n\r\n";
		const ok = `HTTP/2.0 200 OK\r\n${headers}`;
		assert.equal((await simulate(ok + response({}), 0)).title, pr.title);
		assert.equal(limits.length, 1);
		assert.equal(limits[0].until, 2000000000000);
		for (const raw of [ok + limited, `HTTP/2.0 403 Forbidden\r\n${headers}{}`]) {
			await assert.rejects(simulate(raw), error => error instanceof GitHubLimit && error.kind === "primary" && error.until === 2000000000000);
		}
		limits.length = 0;
		await assert.rejects(simulate(`HTTP/2.0 403 Forbidden\r\nRetry-After: 60\r\n${headers}{"message":"secondary rate limit"}`),
			error => error instanceof GitHubLimit && error.kind === "secondary");
		assert.equal(limits[0].until, 2000000000000);
		const start = Date.now();
		await assert.rejects(simulate("HTTP/2.0 403 Forbidden\nRetry-After: 90\n\n{}"), error => error instanceof GitHubLimit
			&& error.kind === "secondary" && !!error.until && error.until >= start + 90000 && error.until <= Date.now() + 90000);
		await assert.rejects(simulate('HTTP/2.0 200 OK\n\n{"errors":[{"message":"You have exceeded a secondary rate limit"}]}', 0),
			error => error instanceof GitHubLimit && error.kind === "secondary" && error.until === undefined);
		await assert.rejects(simulate("HTTP/2.0 401 Unauthorized\n\n"), GitHubAuth);
		await assert.rejects(simulate("", 4), GitHubAuth);
		const partial = await simulate("HTTP/2.0 200 OK\n\n" + response({}, undefined, [{ path: ["repository", "pullRequest", "reviews"] }]));
		assert.match(partial.error ?? "", /Failed: reviews/);
		assert.equal(partial.title, pr.title);
	} finally {
		if (path === undefined) delete process.env.PATH;
		else process.env.PATH = path;
		rmSync(dir, { recursive: true });
	}
}

{
	const check = { __typename: "CheckRun", id: "check", name: "unit", checkSuite: { id: "tests", workflowRun: null },
		status: "COMPLETED", startedAt: now, completedAt: later, conclusion: "FAILURE" };
	const status = { __typename: "StatusContext", id: "status", context: "deploy", createdAt: now, state: "PENDING" };
	const jobs = Array.from({ length: 99 }, (_, i) => ({ ...check, name: `job${i}`, id: `job${i}` }));
	const retry = { ...check, id: "retry", startedAt: later, status: "IN_PROGRESS" };
	const final = { ...status, createdAt: later, id: "final", state: "SUCCESS" };
	const fetch: FetchPage = async (_, __, cursor, field) => {
		if (!cursor) return response({ commits: commits(page([...jobs, check], "more", 103)) });
		assert.equal(field, "commits");
		assert.equal(cursor, "more");
		return response({ commits: commits(page([retry, status, final], undefined, 103)) });
	};
	const running = await lookup(ref, fetch, signal);
	assert.equal(running.ci, "failure");
	assert.equal(running.ciSettled, undefined);
	retry.status = "COMPLETED";
	const done = await lookup(ref, fetch, signal);
	assert.ok(done.ciSettled);
	assert.equal(done.ciSettled, (await once({ commits: commits(page([final, retry, ...jobs.reverse()])) })).ciSettled);
	retry.id = "another";
	const rerun = await lookup(ref, fetch, signal);
	assert.ok(rerun.ciSettled && rerun.ciSettled !== done.ciSettled);
	for (const startedAt of [now, later, null]) {
		const concurrent = { ...check, status: "IN_PROGRESS", startedAt, completedAt: null, conclusion: null };
		const mixed = await once({ commits: commits(page([retry, concurrent])) });
		assert.equal(mixed.error, undefined);
		assert.equal(mixed.ciSettled, undefined);
	}
	final.state = "PENDING";
	assert.equal((await lookup(ref, fetch, signal)).ciSettled, undefined);
	const duplicate = await lookup(ref, async (_, __, cursor) => response({ commits: commits(page([check], cursor ? undefined : "next", 2)) }), signal);
	assert.ok(duplicate.error && duplicate.feedback && !duplicate.ciSettled);
	const partial = await once({ commits: commits(page([check]), "other") });
	assert.ok(partial.error && partial.feedback && !partial.ciSettled);
	await assert.rejects(lookup(ref, async (_, __, cursor) => cursor ? response({ headRefOid: "other" })
		: response({ commits: commits(page([check], "more")) }), signal), /revision changed/);
}

{
	const comment = { id: "c", body: "first", updatedAt: now };
	const review = { ...comment, id: "r", state: "COMMENTED" }, reply = { ...comment, id: "inline" };
	const thread = { id: "t", isResolved: false, comments: page([], "reply") };
	const fetch: FetchPage = async (_, __, cursor, field, id) => {
		if (!cursor) return response({ reviews: page([], "r"), comments: page([], "c"), reviewThreads: page([], "t") });
		if (field === "replies") return response({}, { id, comments: page([reply]) });
		if (field === "reviews") return response({ reviews: page([review]) });
		if (field === "comments") return response({ comments: page([comment]) });
		return response({ reviewThreads: page([thread]) });
	};
	const seen = new Set<string>();
	async function observe() {
		const result = await lookup(ref, fetch, signal);
		assert.equal(result.threads, thread.isResolved ? 0 : 1);
		assert.ok(result.feedback && !seen.has(result.feedback));
		seen.add(result.feedback);
	}
	await observe();
	comment.body = "edited";
	await observe();
	review.updatedAt = later;
	await observe();
	reply.body = "changed";
	await observe();
	thread.isResolved = true;
	await observe();
	const incomplete = await once({ reviews: page([], "loop"), mergeQueueEntry: { state: "UNMERGEABLE" } });
	assert.ok(incomplete.error && !incomplete.feedback && incomplete.queued && incomplete.queueFailed);
}

{
	const unprotected = await once({});
	assert.ok(unprotected.approvalsSatisfied && unprotected.decision && unprotected.conflict === undefined);
	assert.equal((await once({ baseRef: null })).approvalsSatisfied, false);
	assert.equal((await once({ baseRef: { ...pr.baseRef, branchProtectionRule: { requiresApprovingReviews: false } } })).approvalsSatisfied, true);
	const rules = page([{ type: "PULL_REQUEST", parameters: { requiredApprovingReviewCount: 1 } }]);
	assert.equal((await once({ baseRef: { ...pr.baseRef, rules } })).approvalsSatisfied, false);
	const partial = await lookup(ref, async () => response({ mergeable: "CONFLICTING" }, undefined,
		["reviewDecision", "mergeQueueEntry"].map(field => ({ path: ["repository", "pullRequest", field] }))), signal);
	assert.ok(partial.error && partial.feedback && partial.conflict && !partial.approvalsSatisfied);
	assert.equal(partial.queued, undefined);
	assert.equal(partial.decision, undefined);
}
