import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BacklogStore, formatItem, timestamp, type BacklogItem } from "../backlog/store.ts";
import { confirmPR, getPR, permissions } from "../backlog/supervision.ts";
import { persistRefresh } from "../../bakery/pr-refresh.ts";
import { descriptionKey, mutateTask } from "../backlog/task.ts";
import { pending, respond, sendMessage, suspend, takeUpdates, wakeReason } from "../backlog/threads.ts";
import { pauseRun } from "../shared/bakery-groups.ts";
import bakery from "./index.ts";

const cwd = await realpath(await mkdtemp(join(tmpdir(), "bakery-actions-")));
const store = new BacklogStore(join(cwd, "backlog"));
const id = "abc123";
const child = "def456";
const session = "test-session";
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org",
	"-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8" }).trim();
const read = async () => (await store.load()).items.get(id)!.item;
const advice = { context: "Two options", recommendation: "Use the first" };
const input = { summary: "Result", validation: "Test passed", integration: "Review locally" };

function worker() {
	Object.assign(process.env, { BAKERY_ID: id, BAKERY_SESSION: session, BAKERY_MODE: "task", BAKERY_ROOT: cwd, PI_BACKLOG_DIR: store.dir });
	const tools = new Map<string, any>();
	const notices: string[] = [];
	let busy = false, queued = false;
	let messageEnd: (event: object) => Promise<void>;
	bakery({
		on(name: string, handler: typeof messageEnd) { if (name === "message_end") messageEnd = handler; },
		events: { on(name: string, probe: (fn: unknown) => void) {
			if (name === "subagents:work-probe") probe(() => busy);
			if (name === "subagents:steer") probe(async (_ctx: unknown, to: string, text: string) => {
				assert.deepEqual([to, text], ["s12345678", "Clarification"]);
				return 2;
			});
		} },
		registerCommand() {},
		registerTool(tool: { name: string }) { tools.set(tool.name, tool); },
	} as unknown as ExtensionAPI);
	const ctx = {
		cwd, hasPendingMessages: () => queued, sessionManager: { getBranch: () => [] },
		ui: { notify(text: string) { notices.push(JSON.parse(text.slice("bakery:".length)).type); } },
	};
	return { notices, tools, setQueued(value: boolean) { queued = value; }, setBusy(value: boolean) { busy = value; },
		async call(name: string, params: object, interrupt = false) {
			const result = await tools.get(name).execute("call", params, undefined, undefined, ctx);
			if (!interrupt) await messageEnd({ message: { role: "toolResult", toolName: name, details: result.details, content: [{ type: "text", text: "Reworded result" }] } });
			return result;
		} };
}

try {
	process.env.PI_CODING_AGENT_DIR = store.dir;
	process.env.BAKERY_DELIVERY = "branch";
	git("init", "-q", "-b", "main");
	await writeFile(join(cwd, ".gitignore"), "backlog/\n");
	git("add", ".gitignore");
	git("commit", "-qm", "Base");
	const base = git("rev-parse", "HEAD");
	const item: BacklogItem = {
		id, title: "Implement result", body: "", status: "in_progress", assignedTo: "bakery", repos: [cwd],
		created: timestamp(), updated: timestamp(), bakery: { base, branch: "feature", sessions: [session] },
	};
	item.bakery!.reviewed = descriptionKey(item);
	item.parent = "abcdef";
	await store.commit(new Map([[id, formatItem(item)], [item.parent, formatItem({ ...item, id: item.parent, parent: undefined, bakery: undefined })]]), []);
	await writeFile(join(store.dir, "bakery.json"), JSON.stringify({ repositories: { [cwd]: { delivery: "pr" } } }));
	process.env.BAKERY_RUN_DIR = await mkdtemp(join(store.dir, "run-"));
	const task = worker();
	const deliver = () => task.call("finish", input);
	await assert.rejects(deliver(), /task branch/);
	git("switch", "-qc", "feature");
	git("commit", "--allow-empty", "-qm", "Empty");
	await assert.rejects(deliver(), /No committed changes/);
	await writeFile(join(cwd, "result"), "delivery");
	await assert.rejects(deliver(), /not clean/);
	git("add", "result");
	git("commit", "-qm", "Deliver");
	await assert.rejects(task.call("finish", { ...input, validation: " " }), /evidence/);
	await assert.rejects(task.call("checkpoint", { ...input, pullRequests: [] }), /Only PR delivery/);
	for (const kind of ["question", "guidance_change"]) await assert.rejects(task.call("ask", { ...advice, question: "Policy?", kind }), /without a supervisor/);
	const clarification = { to: "s12345678", text: "Clarification" };
	for (const options of [{ thread: "" }, { needsReply: false }]) {
		await assert.rejects(task.call("message", { ...clarification, ...options }), /only for Bakery/);
	}
	assert.match((await task.call("message", clarification)).content[0].text, /queued.*task 2/);
	await task.call("message", { to: item.parent, text: "Confirm?", needsReply: true });
	await assert.rejects(deliver(), /Outstanding/);
	const request = (await read()).bakery!.threads![0];
	await mutateTask(store, id, (_, snapshot) => sendMessage(snapshot, item.parent!, id, "Confirmed", request.id));
	assert.match((await deliver()).content[0].text, /Not delivered.*Confirmed/s);
	await store.commit(new Map([[child, formatItem({ ...item, id: child, parent: id, bakery: undefined })]]), []);
	await assert.rejects(deliver(), /Unfinished child/);
	await mutateTask(store, item.parent, parent => { parent.bakery = { pausedAt: timestamp() }; });
	await assert.rejects(task.call("checkpoint", input), /Bakery paused/);
	await assert.rejects(deliver(), /Bakery paused/);
	await mutateTask(store, item.parent, parent => { delete parent.bakery!.pausedAt; });
	pauseRun(process.env.BAKERY_RUN_DIR);
	await assert.rejects(task.call("checkpoint", input), /Bakery paused/);
	await assert.rejects(deliver(), /Bakery paused/);
	delete process.env.BAKERY_RUN_DIR;
	const first = git("rev-parse", "HEAD");
	assert.equal((await task.call("checkpoint", input)).terminate, false);
	await worker().call("checkpoint", input);
	assert.equal((await read()).bakery?.checkpoints?.length, 1);
	git("switch", "-qc", "child", base);
	const integrate = async (text: string, previous?: string) => {
		await writeFile(join(cwd, "part"), text);
		git("add", "part");
		git("commit", "-qm", text);
		const commit = git("rev-parse", "HEAD");
		await mutateTask(store, child, item => {
			((item.bakery ??= {}).checkpoints ??= []).push({ ...input, commit, repo: cwd, branch: "child", recipient: id, at: "1" });
		});
		git("switch", "-q", "feature");
		git("cherry-pick", previous ? `${previous}..${commit}` : commit);
		const lost = await worker().call("checkpoint", input, true);
		assert.match(lost.content[0].text, /Not delivered/);
		assert.deepEqual((await task.call("checkpoint", input)).content, lost.content);
		await assert.rejects(task.call("checkpoint", { ...input, integrated: [base] }), /Unknown child handoff/);
		await task.call("checkpoint", { ...input, integrated: [commit] });
		return { child, commit, into: git("rev-parse", "HEAD") };
	};
	const one = await integrate("one");
	git("switch", "-qc", "upstream", base);
	git("commit", "--allow-empty", "-qm", "Upstream");
	git("rebase", "upstream", "feature");
	assert.equal(git("rev-parse", `refs/bakery/handoffs/${first}`), first);
	git("switch", "-q", "child");
	const two = await integrate("two", one.commit);
	assert.deepEqual((await read()).bakery?.integrations, [one, two]);
	await mutateTask(store, id, item => { item.dependsOn = [child]; });
	await assert.rejects(deliver(), /Depends on/);
	const final = git("rev-parse", "upstream");
	await mutateTask(store, child, item => {
		item.status = "done";
		item.bakery!.start = final;
		item.bakery!.deliveries = [{ ...input, commit: final, repo: cwd, branch: `bakery-${child}`, at: "2" }];
	});
	assert.equal((await deliver()).terminate, false, "must see the new child result first");
	assert.deepEqual(task.notices, []);
	assert.equal((await deliver()).terminate, true);
	assert.deepEqual(task.notices, ["finished"]);
	const done = await read();
	assert.equal(done.status, "done");
	assert.deepEqual(done.bakery?.integrations?.at(-1), { child, commit: final, into: git("rev-parse", "HEAD") });
	assert.equal(done.bakery?.deliveries?.[0].commit, git("rev-parse", "HEAD"));
	assert.equal(git("rev-parse", "main"), base);

	delete item.parent;
	await store.commit(new Map([[id, formatItem(item)]]), [child, "abcdef"]);
	process.env.BAKERY_DELIVERY = "pr";
	await mutateTask(store, id, item => { item.bakery!.base = git("rev-parse", "HEAD"); });
	const publisher = worker();
	await assert.rejects(publisher.call("finish", input), /requires verified/);

	// Simulated gh views: independent drafts without gh stack, then a stack on #2.
	const gh = new Map<number, { base: string; head: string }>();
	function verified(...numbers: number[]) {
		const pullRequests = numbers.map(number => ({ repository: "owner/repo", number, url: `https://github.com/owner/repo/pull/${number}` }));
		const validation = numbers.map(n => {
			const { base, head } = gh.get(n)!;
			assert.equal(git("merge-base", base, head), base);
			return `#${n} ${base}..${head}`;
		}).join("\n");
		return { ...input, validation, pullRequests };
	}
	gh.set(1, { base, head: first });
	gh.set(2, { base, head: one.commit });
	await publisher.call("checkpoint", verified(1));
	await worker().call("checkpoint", verified(1));
	await publisher.call("checkpoint", verified(2));
	gh.set(3, { base: one.commit, head: two.commit });
	await publisher.call("checkpoint", verified(2, 3));
	const [bottom, pr] = verified(2, 3).pullRequests.map(ref => ref.url);
	const comment = { url: `${pr}#discussion_r123`, author: "reviewer", version: "2026-12-10T09:00:00Z", thread: "T1" };
	const requestFeedback = (...feedback: object[]) => publisher.call("request_feedback_authorization", { pr, feedback });
	await assert.rejects(requestFeedback({ ...comment, url: `${bottom}#issuecomment-1` }), /link/);
	await assert.rejects(requestFeedback({ ...comment, version: " " }), /version/);
	await assert.rejects(publisher.call("maintain_pr", { pr: "owner/repo#99", mergeHold: "check release" }), /owned PR/);
	await assert.rejects(publisher.call("maintain_pr", { pr, mergeHold: " " }), /nonblank/);
	await assert.rejects(publisher.call("maintain_pr", { pr, prerequisite: { url: "owner/repo#99", destination: "main" } }), /recorded PR/);
	await publisher.call("maintain_pr", { pr, prerequisite: { url: bottom, destination: "main", merged: true } });
	assert.deepEqual(getPR(await read(), pr)?.prerequisite, { url: bottom, destination: "main" });
	assert.match((await requestFeedback({ ...comment, granted: true })).content[0].text, /Feedback pending/);
	await mutateTask(store, id, item => {
		const top = getPR(item, pr)!;
		top.feedback![0].granted = true;
		top.merge = "stack-base";
	});
	await assert.rejects(publisher.call("maintain_pr", { pr, prerequisite: { url: bottom, destination: "other" } }), /merge authorization/);
	const edited = { ...comment, version: "2026-12-10T09:10:00Z" };
	await requestFeedback(comment, edited);
	assert.deepEqual(getPR(await read(), pr)?.feedback, [{ ...comment, granted: true }, edited]);
	await publisher.call("maintain_pr", { pr, retire: [comment] });
	assert.deepEqual(getPR(await read(), pr)?.feedback, [edited]);
	const start = Date.now();
	await publisher.call("maintain_pr", { pr: bottom, stackCiWait: true });
	const deadline = getPR(await read(), bottom)!.deadline!;
	assert(deadline >= start + 7200000 && deadline <= Date.now() + 7200000);
	await mutateTask(store, id, item => { getPR(item, bottom)!.deadline = deadline - 60000; });
	assert((await worker().call("suspend", { reason: "CI above", stackCiWait: bottom })).terminate);
	assert.equal(getPR(await read(), bottom)?.deadline, deadline - 60000);
	await mutateTask(store, id, item => { delete item.bakery!.wait; });
	await publisher.call("maintain_pr", { pr: bottom, stackCiWait: false });
	assert.equal(getPR(await read(), bottom)?.deadline, undefined);
	// #2 squash-merged; gh stack restacks #3 onto the squash without a new PR.
	const squash = git("commit-tree", `${one.commit}^{tree}`, "-p", base, "-m", "Squash");
	const restacked = git("commit-tree", `${two.commit}^{tree}`, "-p", squash, "-m", "Restack");
	gh.set(3, { base: squash, head: restacked });
	await mutateTask(store, id, item => { item.bakery!.base = squash; });
	await publisher.call("checkpoint", verified(2, 3));
	const checkpoints = (await read()).bakery!.checkpoints!;
	assert.deepEqual(checkpoints.map(c => c.pullRequests?.map(p => p.number)), [[1], [2], [2, 3], [2, 3]]);
	assert(checkpoints.every(c => c.recipient === "pr" && c.commit === checkpoints[0].commit));
	assert.equal(checkpoints.at(-1)?.validation, verified(2, 3).validation);

	await store.commit(new Map([[child, formatItem({ ...item, id: child, parent: id, repos: [store.dir], status: "in_review", bakery: undefined })]]), []);
	await mutateTask(store, id, (item, snapshot) => {
		item.bakery!.followUp = true;
		sendMessage(snapshot, "session:operator", id, "Check squash", undefined, false);
	});
	assert.match((await publisher.call("finish", verified(3))).content[0].text, /Not delivered.*Check squash/s);
	assert.equal((await read()).bakery?.followUp, true);
	await assert.rejects(publisher.call("finish", verified(3)), /Unfinished child/);
	assert.equal((await publisher.call("deliver", verified(3))).terminate, false);
	const review = await read();
	assert.equal(review.status, "in_review");
	assert.equal(review.bakery?.followUp, true);
	assert.deepEqual(review.bakery?.pullRequests, verified(1, 2, 3).pullRequests);
	assert.deepEqual(review.bakery?.deliveries?.at(-1)?.pullRequests, verified(3).pullRequests);
	await mutateTask(store, child, item => { item.status = "done"; });
	assert.match((await publisher.call("finish", input)).content[0].text, /Child .* done/);
	const merged = verified(1, 2, 3).pullRequests.map(p => p.url);
	await assert.rejects(publisher.call("finish", { ...input, merged: merged.slice(1) }), /every owned PR/);
	const branches = { headRef: "topic", target: "main" };
	assert.equal((await publisher.call("finish", { ...input, merged, mergedBranches: [{ url: bottom, ...branches }] })).terminate, true);
	assert.deepEqual(getPR(await read(), bottom)?.verified, branches);
	assert.equal(getPR(await read(), pr)?.verified, true);
	assert.equal((await read()).status, "done");
	assert.equal((await read()).bakery?.deliveries?.length, 1);

	for (const mode of ["supervised", "autonomous"] as const) {
		await store.commit(new Map([[id, formatItem({ ...item, bakery: { ...item.bakery, policy: { mode, source: "repository" } } })]]), [child]);
		const owner = worker();
		const publication = { ...input, pullRequests: [{ ...verified(3).pullRequests[0], target: "main" }] };
		await owner.call("checkpoint", publication);
		const observe = async (target: string) => persistRefresh(store, { snapshot: await store.load() }, [{ id, url: pr, status: {
			state: "OPEN", head: "sha", headRef: "topic", target, title: "PR", updatedAt: "1", isDraft: true,
			ci: "pending", review: "waiting", mergeable: "unknown", threads: 0, fetched: 1, approvalsSatisfied: false,
		} }], new AbortController().signal);
		const permission = async () => permissions(await read(), pr);
		const displayed = async () => getPR(await read(), pr)!;
		if (mode === "supervised") {
			await observe("main");
			assert.deepEqual(await permission(), { autonomous: false, ready: false, mergeTarget: null });
			for (const action of ["ready", "merge"] as const) await confirmPR(store, id, pr, await displayed(), action);
		} else {
			await observe("release");
			assert.equal((await permission()).hold, "unexpected");
			const stale = await displayed();
			await assert.rejects(confirmPR(store, id, pr, stale, "merge"), /destination hold/);
			await assert.rejects(owner.call("request_feedback_authorization", { pr, feedback: [comment] }), /Autonomous/);
			await assert.rejects(owner.call("maintain_pr", { pr, invalidate: true }), /Autonomous/);
			await observe("main");
			assert.equal((await permission()).mergeTarget, "main");
			await observe("release");
			await assert.rejects(confirmPR(store, id, pr, stale, "accept"), /changed/);
			await confirmPR(store, id, pr, await displayed(), "accept");
			assert.equal((await permission()).mergeTarget, "release");
			await observe("main");
			assert.equal((await permission()).mergeTarget, null);
			await confirmPR(store, id, pr, await displayed(), "accept");
		}
		assert.equal((await permission()).ready, true);
		assert.equal((await permission()).mergeTarget, "main");
		const hold = (mergeHold: string | false) => owner.call("maintain_pr", { pr, mergeHold });
		assert.match((await hold("check release")).content[0].text, /do not merge or enqueue.*check release/);
		assert.deepEqual(await permission(), { autonomous: mode === "autonomous", ready: true, mergeTarget: null });
		await mutateTask(store, id, item => { getPR(item, pr)!.mergeHold!.nextCheck = 0; });
		assert.equal((await owner.call("suspend", { reason: "release" })).terminate, false);
		await assert.rejects(owner.call("suspend", { reason: "release" }), /verification due/);
		await hold(false);
		assert.equal((await permission()).mergeTarget, "main");
		await assert.rejects(owner.call("finish", publication), /every owned PR/);
		await owner.call("finish", { ...publication, merged: [pr], mergedBranches: [{ url: pr, ...branches }] });
		assert.equal((await read()).status, "done");
		assert.deepEqual((await displayed()).verified, branches);
	}

	await store.commit(new Map([[id, formatItem(item)]]), [child]);
	process.env.BAKERY_DELIVERY = "branch";
	const next = worker();
	const wait = () => next.call("suspend", { reason: "Decision" });
	await next.call("ask", { ...advice, question: "Which?" });
	await assert.rejects(next.call("finish", input), /Outstanding questions/);
	const thread = (await read()).bakery!.threads![0].id;
	await mutateTask(store, id, (_, snapshot) => respond(snapshot, id, thread, 1, "human", "answer", "First"));
	const raced = await wait();
	assert.equal(raced.terminate, false);
	assert.match(raced.content[0].text, /First/);
	await next.call("ask", { ...advice, question: "Why?", thread });
	next.setBusy(true);
	await assert.rejects(wait(), /background work/);
	next.setBusy(false);
	assert.deepEqual(next.notices, []);
	await wait();
	assert.deepEqual(next.notices, ["suspended"]);
	const prior = (await read()).bakery!.wait;
	assert.deepEqual(prior, { reason: "Decision" });

	await store.commit(new Map([[child, formatItem({ ...item, id: child, parent: id, bakery: undefined })]]), []);
	const questions = await mutateTask(store, child, (_, snapshot) => ["How?", "When?"].map(text => sendMessage(snapshot, child, id, text, undefined, true)));
	await mutateTask(store, id, item => { delete item.bakery!.wait; item.dependsOn = [child]; });
	const supervisor = worker();
	supervisor.setQueued(true);
	for (const name of ["checkpoint", "deliver", "finish", "suspend"]) {
		await assert.rejects(supervisor.call(name, name === "suspend" ? { reason: "Decision" } : input), /queued messages/);
	}
	supervisor.setQueued(false);
	const race = await supervisor.call("suspend", { reason: "Decision" }, true);
	assert.match(race.content[0].text, /Not suspended.*How\?.*When\?/s);
	assert.deepEqual((await supervisor.call("suspend", { reason: "Decision" })).content, race.content);
	await assert.rejects(supervisor.call("checkpoint", input), /Depends on/);
	const answer = () => supervisor.call("message", { to: child, thread: questions[1].id, text: "Today" });
	await mutateTask(store, id, item => { delete item.assignedTo; });
	await assert.rejects(answer(), /assignment/);
	await mutateTask(store, id, item => { item.assignedTo = "bakery"; });
	assert.equal((await answer()).terminate, false);
	assert.deepEqual(supervisor.notices, []);
	await supervisor.call("ask", { ...advice, question: "Further advice?" });
	const deferredReply = await supervisor.call("suspend", { reason: "Advice" });
	assert.equal(deferredReply.terminate, true);
	assert.match(deferredReply.content[0].text, /owe replies/);
	assert(deferredReply.content[0].text.includes(questions[0].id));
	assert(!deferredReply.content[0].text.includes(questions[1].id));

	const middle = "abcdef";
	const nested: BacklogItem = { ...item, id: child, parent: middle, status: "done", guidance: "Local decision",
		bakery: { deliveries: [{ ...input, commit: final, repo: cwd, branch: `bakery-${child}`, at: "1" }] } };
	await store.commit(new Map([[id, formatItem(item)], [child, formatItem(nested)],
		[middle, formatItem({ ...item, id: middle, parent: id, status: "done", repos: ["/other"], bakery: undefined })]]), []);
	const route = { to: child, text: "Fix CI", needsReply: true };
	const owner = worker();
	process.env.BAKERY_DELIVERY = "pr";
	await assert.rejects(owner.call("message", route), /same-home/);
	await mutateTask(store, middle, item => {
		item.repos = [cwd];
		item.bakery = { deliveries: [{ ...input, commit: final, repo: cwd, branch: `bakery-${middle}`, at: "1" }],
			seenChildren: [{ id: child, status: "done", deliveries: 1 }] };
	});
	await assert.rejects(owner.call("message", { ...route, thread: "missing" }), /matching open/);
	const current = await store.load();
	assert.equal(current.items.get(child)!.item.status, "done");
	assert.throws(() => sendMessage(current, "session:operator", child, "Reopen"), /active Bakery/);
	await owner.call("message", route);
	const reopened = await store.load();
	const implementer = reopened.items.get(child)!.item;
	assert.equal(implementer.status, "in_review");
	assert.equal(reopened.items.get(middle)!.item.status, "in_review");
	assert.equal(implementer.guidance, undefined);
	assert.match(implementer.body, /Local decision/);
	assert.match(takeUpdates(reopened, child).join(), /Fix CI/);
	sendMessage(reopened, child, id, "Working", pending(reopened)[0].thread.id);
	assert.match(takeUpdates(reopened, id).join(), /Working/);
	assert(suspend(reopened, id, "Await nested follow-up"));
	implementer.status = "done";
	implementer.bakery!.completions = [{ ...input, at: "2", summary: "CI fixed" }];
	assert.equal(wakeReason(reopened, id), "handoff");
	assert.match(takeUpdates(reopened, id).join(), /CI fixed/);
	assert.match(takeUpdates(reopened, middle).join(), /CI fixed/, "rapid re-finish wakes the direct parent too");
	await mutateTask(store, child, item => { item.status = "in_progress"; });
	await mutateTask(store, middle, item => { item.status = "done"; });
	await owner.call("message", { to: child, text: "Legacy follow-up" });
	const legacy = await store.load();
	assert.equal(legacy.items.get(child)!.item.status, "in_review");
	assert.equal(legacy.items.get(middle)!.item.status, "in_review");
	await writeFile(join(store.dir, "bakery.json"), JSON.stringify({ repositories: { [cwd]: { delivery: "local" } } }));
	await store.commit(new Map([[child, formatItem(nested)]]), []);
	await assert.rejects(owner.call("message", route), /active Bakery/);
	await store.commit(new Map(), [middle, child]);
	process.env.BAKERY_DELIVERY = "branch";
	await store.commit(new Map([[id, formatItem(item)], [child, formatItem({ ...item, id: child, parent: id, bakery: { wait: { reason: "Reply" } } })]]), []);
	await mutateTask(store, child, (_, snapshot) => sendMessage(snapshot, child, id, "Ready?", undefined, true));
	const deferred = worker();
	assert.match((await deferred.call("finish", input)).content[0].text, /Not delivered.*Ready\?/s);
	const defer = () => deferred.call("suspend", { reason: "Need child" });
	await assert.rejects(defer(), /Wait deadlock: abc123 awaits child def456.*needs answer.*abc123/);
	assert.equal((await read()).bakery?.wait, undefined);
	await deferred.call("ask", { ...advice, question: "Can we proceed?" });
	assert.equal((await defer()).terminate, true, "a human decision can wake the supervisor");

	await store.commit(new Map([[id, formatItem({ ...item, title: "[non-code] Investigation only" })]]), [child]);
	process.env.BAKERY_DELIVERY = "findings";
	const investigation = worker();
	await assert.rejects(investigation.call("finish", input), /external description/);
	await mutateTask(store, id, item => { item.bakery!.reviewed = descriptionKey(item); });
	await assert.rejects(investigation.call("checkpoint", input), /code task/);
	const to = "session:operator";
	const steering = await mutateTask(store, id, (_, snapshot) => sendMessage(snapshot, to, id, "Findings?", undefined, true));
	assert.match((await investigation.call("finish", input)).content[0].text, /Findings\?/);
	await assert.rejects(investigation.call("finish", input), /Outstanding/);
	await assert.rejects(investigation.call("suspend", { reason: "Operator" }), /owe replies/);
	const reply = { to, thread: steering.id, text: "See results" };
	await assert.rejects(investigation.call("message", { ...reply, needsReply: true }), /cannot require/);
	await investigation.call("message", reply);
	assert.deepEqual(pending(await store.load()), []);
	await investigation.call("finish", input);
	assert.equal((await read()).bakery?.deliveries?.[0].commit, undefined);
} finally {
	await rm(cwd, { recursive: true, force: true });
}
