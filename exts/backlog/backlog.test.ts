import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_BODY_BYTES, runBacklogOperations, statusSummary, type OperationContext } from "./operations.ts";
import { repoLabel } from "./repo.ts";
import { BacklogStore, formatItem, parseItem, referencedItems } from "./store.ts";
import { mutateTask } from "./task.ts";
import { pending } from "./threads.ts";

let failures = 0;
function check(name: string, condition: boolean): void {
	if (condition) console.log(`  ok  ${name}`);
	else {
		failures++;
		console.error(`FAIL  ${name}`);
	}
}

async function rejects(promise: Promise<unknown>, pattern: RegExp): Promise<boolean> {
	try {
		await promise;
		return false;
	} catch (error) {
		return pattern.test(error instanceof Error ? error.message : String(error));
	}
}

function addedId(line: string | undefined): string {
	return /^added (\S+)/.exec(line ?? "")?.[1] ?? "";
}

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "backlog-test-"));
	process.env.PI_CODING_AGENT_DIR = root;
	try {
		const home = join(root, "home");
		const repo = join(home, "repos", "project");
		mkdirSync(join(repo, ".git", "worktrees", "feature"), { recursive: true });
		mkdirSync(join(repo, "src"), { recursive: true });
		const worktree = join(root, "worktrees", "feature");
		mkdirSync(worktree, { recursive: true });
		writeFileSync(join(worktree, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "feature")}\n`);
		writeFileSync(join(repo, ".git", "worktrees", "feature", "commondir"), "../..\n");
		check(
			"repo labels map subdirectories, missing paths, and linked worktrees to the main repository under ~",
			repoLabel("src", repo, home) === "~/repos/project" &&
				repoLabel("~/repos/project/planned/module", root, home) === "~/repos/project" &&
				repoLabel(worktree, root, home) === "~/repos/project",
		);

		const store = new BacklogStore(join(root, "store"));
		const context: OperationContext = { cwd: join(repo, "src"), sessionId: "session-1", home };
		const added = await runBacklogOperations(
			store,
			[
				{ action: "add", title: "Refactor parser", body: "Context and definition of done." },
				{ action: "add", title: "Shared fix", repos: [repo, "~/other"], status: "done" },
			],
			context,
		);
		const id = addedId(added[0]);
		const get = async (store: BacklogStore, id: string) => (await store.load()).items.get(id)!.item;
		const parsed = await get(store, id);
		check(
			"added items round-trip through storage",
			parsed.title === "Refactor parser" &&
				parsed.status === "open" &&
				parsed.repos.join() === "~/repos/project" &&
				parsed.createdInSession === "session-1" &&
				parsed.body === "Context and definition of done.",
		);
		const [listed] = await runBacklogOperations(store, [{ action: "list" }], context);
		check("list defaults to active items in the current repository", listed === `backlog items for ~/repos/project (1):\n${id} [open] Refactor parser`);
		const shared = addedId(added[1]);
		const references = await referencedItems(
			[`branch zzzzzz 9${id}`, `Then ${shared}, after ~/.pi/agent/backlog/${id}.md and ${shared}`],
			store,
		);
		check(
			"referenced items are existing whole-token IDs in first-mention order",
			JSON.stringify(references) ===
				JSON.stringify([
					{ id: shared, title: "Shared fix" },
					{ id, title: "Refactor parser" },
				]),
		);

		const failed = await rejects(
			runBacklogOperations(store, [{ action: "append", id, text: "lost" }, { action: "delete", id: "zzzzzz" }], context),
			/not found/,
		);
		check("failed batches write nothing", failed && formatItem(await get(store, id)) === formatItem(parsed));

		const [read] = await runBacklogOperations(store, [{ action: "read", id }], context);
		const revision = /^revision: (\S+)$/m.exec(read ?? "")?.[1];
		await runBacklogOperations(store, [{ action: "append", id, text: "Started." }], context);
		check(
			"body replacement rejects stale revisions",
			await rejects(runBacklogOperations(store, [{ action: "update", id, body: "overwrite", revision }], context), /changed since/),
		);

		await Promise.all(
			Array.from({ length: 8 }, (_, index) =>
				runBacklogOperations(new BacklogStore(store.dir), [{ action: "append", id, text: `entry ${index}` }], context),
			),
		);
		const body = (await get(store, id)).body;
		check(
			"concurrent batches serialize without losing appends",
			Array.from({ length: 8 }, (_, index) => body.includes(`entry ${index}`)).every(Boolean) &&
				body.match(/^## Log$/gm)?.length === 1,
		);

		const assignments = new BacklogStore(join(root, "assignments"));
		const owner = addedId((await runBacklogOperations(assignments, [{ action: "add", title: "Plan", assignedTo: "Team A" }], context))[0]);
		const [standard] = await runBacklogOperations(assignments, [
			{ action: "read", id: owner },
			{ action: "update", id: owner, rigor: "thorough" },
		], context);
		const [inherited, explicit, manual] = await runBacklogOperations(assignments, [
			{ action: "add", title: "Inherit", parent: owner },
			{ action: "add", title: "Override", parent: owner, assignedTo: "Nat", rigor: "standard" },
			{ action: "add", title: "Manual", parent: owner, assignedTo: "" },
			{ action: "update", id: owner, assignedTo: "Team B", rigor: "standard" },
		], context);
		const [mine, assigned, , free] = await runBacklogOperations(assignments, [
			{ action: "list", assignedTo: "Team A" },
			{ action: "read", id: addedId(explicit) },
			{ action: "update", id: owner, assignedTo: "" },
			{ action: "list", assignedTo: "" },
		], context);
		check("assignment is inherited once, independently of status", mine.endsWith(`(1):\n${addedId(inherited)} [open, assigned to Team A] Inherit`) &&
			assigned.startsWith(`${addedId(explicit)} [open, assigned to Nat]`) && free.endsWith(`(2):\n${owner} [open] Plan\n  ${addedId(manual)} [open] Manual`));

		const [child, unassigned] = await runBacklogOperations(assignments, [inherited, manual].map(line => ({ action: "read", id: addedId(line) })), context);
		check("rigor defaults to standard and children inherit once unless overridden",
			standard.includes("rigor: standard") && assigned.includes("rigor: standard") &&
			child.includes("rigor: thorough") && unassigned.includes("rigor: thorough"));
		check("invalid rigor rejected", await rejects(runBacklogOperations(assignments, [{ action: "update", id: owner, rigor: "fast" }], context), /rigor/));

		const tree = new BacklogStore(join(root, "tree"));
		const planId = addedId((await runBacklogOperations(tree, [{ action: "add", title: "Plan" }], context))[0]);
		const [first, second] = await runBacklogOperations(
			tree,
			[
				{ action: "add", title: "Step 1", parent: planId },
				{ action: "add", title: "Step 2", parent: planId, status: "in_progress" },
			],
			context,
		);
		const [step1, step2] = [addedId(first), addedId(second)];
		const [children, readPlan, readStep] = await runBacklogOperations(
			tree,
			[
				{ action: "list", parent: planId },
				{ action: "read", id: planId },
				{ action: "read", id: step1 },
			],
			context,
		);
		check(
			"parents round-trip, filter list, and appear in read output",
			(await get(tree, step1)).parent === planId &&
				children ===
					`backlog items for ~/repos/project (2):\n${step2} [in_progress] Step 2\n${step1} [open] Step 1` &&
				readPlan?.includes(`children (2):\n  ${step2} [in_progress] Step 2\n  ${step1} [open] Step 1`) === true &&
				readStep?.includes(`parent: ${planId} [in_progress] Plan`) === true,
		);
		const [nested] = await runBacklogOperations(tree, [{ action: "list" }], context);
		check(
			"unfiltered list nests children beneath their parent with indentation",
			nested ===
				`backlog items for ~/repos/project (3):\n${planId} [in_progress] Plan\n  ${step2} [in_progress] Step 2\n  ${step1} [open] Step 1`,
		);
		// Orphan case: child whose parent status excludes it from the filtered set.
		const [orphanList] = await runBacklogOperations(tree, [{ action: "list", statuses: ["open"] }], context);
		check(
			"children whose parent is not in the filtered set appear as top-level orphans",
			orphanList === `backlog items for ~/repos/project (1):\n${step1} [open] Step 1`,
		);
		check(
			"missing, self, and cyclic parents are rejected",
			(await rejects(runBacklogOperations(tree, [{ action: "add", title: "Orphan", parent: "zzzzzz" }], context), /not found/)) &&
				(await rejects(runBacklogOperations(tree, [{ action: "update", id: planId, parent: planId }], context), /descendants/)) &&
				(await rejects(runBacklogOperations(tree, [{ action: "update", id: planId, parent: step1 }], context), /descendants/)),
		);
		check(
			"deleting a parent requires deleting or detaching its children first",
			(await rejects(runBacklogOperations(tree, [{ action: "delete", id: planId }], context), /has children/)) &&
				(await runBacklogOperations(
					tree,
					[
						{ action: "update", id: step1, parent: "" },
						{ action: "delete", id: step2 },
						{ action: "delete", id: planId },
					],
					context,
				)).at(-1) === `deleted ${planId}` &&
				(await get(tree, step1)).parent === undefined,
		);

		const advice = new BacklogStore(join(root, "advice"));
		const advicePlan = addedId((await runBacklogOperations(advice, [{ action: "add", title: "Release" }], context))[0]);
		const adviceChildren = await runBacklogOperations(
			advice,
			[
				{ action: "add", title: "Build", parent: advicePlan },
				{ action: "add", title: "Test", parent: advicePlan },
				{ action: "add", title: "Document", parent: advicePlan },
			],
			context,
		);
		const [adviceBuild, adviceTest, adviceDocument] = adviceChildren.map(addedId);
		const firstCompletion = await runBacklogOperations(advice, [{ action: "update", id: adviceBuild, status: "done" }], context);
		const finalCompletions = await runBacklogOperations(
			advice,
			[
				{ action: "update", id: adviceTest, status: "done" },
				{ action: "update", id: adviceDocument, status: "dropped" },
			],
			context,
		);
		const advisory = `Parent ${advicePlan} [in_progress] Release: all children are done or dropped. Read the parent and check its Done criteria and remaining parent-level work. Mark it done if complete; otherwise record what remains and set its status to reflect that work.`;
		check(
			"an all-terminal child set produces one advisory for an active parent",
			finalCompletions.length === 3 && finalCompletions.filter((line) => line === advisory).length === 1,
		);
		check(
			"a done child starts its open parent and records the trigger",
			firstCompletion.length === 2 && firstCompletion[1].startsWith(`Marked parent ${advicePlan} in_progress`) &&
				(await get(advice, advicePlan)).status === "in_progress" &&
				(await get(advice, advicePlan)).body.includes(`descendant ${adviceBuild} is done`),
		);
		await runBacklogOperations(advice, [{ action: "update", id: advicePlan, status: "done" }], context);
		check(
			"terminal parents do not produce advisories",
			(await runBacklogOperations(advice, [{ action: "add", title: "Late task", parent: advicePlan, status: "done" }], context))
				.length === 1,
		);

		await runBacklogOperations(advice, [{ action: "update", id: advicePlan, status: "open" }], context);
		const startedResults = await runBacklogOperations(
			advice,
			[
				{ action: "update", id: adviceBuild, status: "done" },
				{ action: "add", title: "Publish", parent: advicePlan, status: "in_progress" },
			],
			context,
		);
		check(
			"done and in_progress children start their open parent only once per batch",
			startedResults.filter((line) => line.startsWith(`Marked parent ${advicePlan} in_progress`)).length === 1 &&
				(await get(advice, advicePlan)).status === "in_progress",
		);
		for (const status of ["in_progress", "done", "dropped"] as const) {
			const results = await runBacklogOperations(
				advice,
				[
					{ action: "update", id: adviceBuild, status: "in_progress" },
					{ action: "update", id: advicePlan, status },
				],
				context,
			);
			check(`a parent set to ${status} in the same batch is not automatically changed`,
				results.length === 2 && (await get(advice, advicePlan)).status === status);
		}
		const reversedStart = await runBacklogOperations(
			advice,
			[
				{ action: "update", id: advicePlan, status: "open" },
				{ action: "update", id: adviceBuild, status: "in_progress" },
				{ action: "update", id: adviceBuild, status: "open" },
			],
			context,
		);
		check("a child reverted to open in the same batch does not start its parent", reversedStart.length === 3 &&
			(await get(advice, advicePlan)).status === "open");

		const completedPlan = addedId((await runBacklogOperations(advice, [{ action: "add", title: "Completed plan" }], context))[0]);
		const completedChild = await runBacklogOperations(
			advice,
			[{ action: "add", title: "Only task", parent: completedPlan, status: "done" }],
			context,
		);
		check(
			"an all-done child set starts its parent but leaves completion manual",
			completedChild.length === 3 && completedChild[2] ===
				`Parent ${completedPlan} [in_progress] Completed plan: all children are done or dropped. Read the parent and check its Done criteria and remaining parent-level work. Mark it done if complete; otherwise record what remains and set its status to reflect that work.`,
		);

		const progressPlan = addedId((await runBacklogOperations(advice, [{ action: "add", title: "Progress plan" }], context))[0]);
		const progressResults = await runBacklogOperations(
			advice,
			[{ action: "add", title: "Working task", parent: progressPlan, status: "in_progress" }],
			context,
		);
		const progressParent = (await get(advice, progressPlan));
		check(
			"an in_progress child starts its parent and logs the trigger",
			progressResults.length === 2 && progressParent.status === "in_progress" &&
				progressParent.body.includes(`descendant ${addedId(progressResults[0])} is in_progress`),
		);
		const appendContext = { ...context, now: new Date("2026-01-01T00:00:00Z") };
		const logOverhead = Buffer.byteLength(`\n\n## Log\n\n### 2026-01-01T00:00:00Z (session ${context.sessionId})\n\n`);
		const nearLimit = addedId((await runBacklogOperations(advice, [{
			action: "add", title: "Near limit", body: "x".repeat(MAX_BODY_BYTES - logOverhead - 6) + "é",
		}], appendContext))[0]);
		const append = (text: string) => runBacklogOperations(advice, [{ action: "append", id: nearLimit, text }], appendContext);
		check(
			"append overflow reports the UTF-8 budget after log overhead and suggests child items",
			await rejects(append("ééx"), /Append at most 4 UTF-8 bytes.*distinct work items.*children/) &&
				(await append("éé"))[0]?.startsWith(`appended to ${nearLimit} `) === true &&
				await rejects(append("x"), /Nothing was saved\. Read the item and `update` the body/),
		);

		const fullPlan = addedId((await runBacklogOperations(advice,
			[{ action: "add", title: "Full log", body: "x".repeat(MAX_BODY_BYTES) }], context))[0]);
		const beforeFailure = JSON.stringify([...(await advice.load()).items]);
		check(
			"an automatic parent log failure identifies the full parent and rolls back the entire batch",
			await rejects(runBacklogOperations(advice,
				[{ action: "add", title: "Working task", parent: fullPlan, status: "in_progress" }], context),
				new RegExp(`Backlog item ${fullPlan} would exceed 50,000 bytes\\. Nothing was saved\\. Read the item`)) &&
				JSON.stringify([...(await advice.load()).items]) === beforeFailure &&
				(await get(advice, fullPlan)).status === "open",
		);

		const depth = new BacklogStore(join(root, "depth"));
		const addLevel = async (parent?: string) => addedId((await runBacklogOperations(depth,
			[{ action: "add", title: "Level", parent }], context))[0]);
		const topLevel = await addLevel();
		let leaf = topLevel;
		for (let level = 2; level <= 5; level++) leaf = await addLevel(leaf);
		const otherRoot = await addLevel();
		check("five levels fit but a sixth cannot be added or introduced by moving a subtree",
			await rejects(addLevel(leaf), /maximum backlog depth 5/) &&
			await rejects(runBacklogOperations(depth, [{ action: "update", id: topLevel, parent: otherRoot }], context), /maximum backlog depth 5/));

		const ancestors = new BacklogStore(join(root, "ancestors"));
		for (const middleStatus of ["open", "in_progress", "done", "dropped"] as const) {
			const top = addedId((await runBacklogOperations(ancestors, [{ action: "add", title: "Top" }], context))[0]);
			const middle = addedId((await runBacklogOperations(ancestors,
				[{ action: "add", title: "Middle", parent: top, status: middleStatus }], context))[0]);
			await runBacklogOperations(ancestors, [{ action: "update", id: top, status: "open" }], context);
			const results = await runBacklogOperations(ancestors,
				[{ action: "add", title: "Leaf", parent: middle, status: "in_progress" }], context);
			const leaf = addedId(results[0]);
			const topItem = (await get(ancestors, top));
			const middleItem = (await get(ancestors, middle));
			check(`progress propagates through an ancestor with status ${middleStatus} without changing non-open statuses`,
				topItem.status === "in_progress" && topItem.body.includes(`descendant ${leaf} is in_progress`) &&
					middleItem.status === (middleStatus === "open" ? "in_progress" : middleStatus) &&
					results.length === (middleStatus === "open" ? 3 : 2));
		}
		const blockedTop = addedId((await runBacklogOperations(ancestors,
			[{ action: "add", title: "Full ancestor", body: "x".repeat(MAX_BODY_BYTES) }], context))[0]);
		const blockedMiddle = addedId((await runBacklogOperations(ancestors,
			[{ action: "add", title: "Middle", parent: blockedTop }], context))[0]);
		const ancestorFiles = JSON.stringify([...(await ancestors.load()).items]);
		check("an ancestor log failure rolls back child creation and all ancestor changes",
			await rejects(runBacklogOperations(ancestors,
				[{ action: "add", title: "Leaf", parent: blockedMiddle, status: "in_progress" }], context), /would exceed 50,000 bytes/) &&
				(await get(ancestors, blockedMiddle)).status === "open" &&
				(await get(ancestors, blockedTop)).status === "open" &&
				JSON.stringify([...(await ancestors.load()).items]) === ancestorFiles);

		const bakery = new BacklogStore(join(root, "bakery"));
		const supervisor = addedId((await runBacklogOperations(bakery, [{ action: "add", title: "Plan", assignedTo: "bakery" }], context))[0]);
		const worker = addedId((await runBacklogOperations(bakery, [{ action: "add", title: "Implement", parent: supervisor }], context))[0]);
		await mutateTask(bakery, worker, item => {
			(item.bakery ??= {}).threads = [{ id: "legacy", kind: "question", messages: [
				{ author: worker, action: "ask", at: item.created, text: "Which platform?" },
			] }];
		});
		const reads = [supervisor, worker].map(id => ({ action: "read", id, section: "messages" }));
		check("worker conversations appear once on both items", (await runBacklogOperations(bakery, reads, context)).every(
			text => text.split("Which platform?").length === 2 && text.includes(`awaiting ${supervisor}`)));
		check("completion cannot discharge worker requests", await rejects(
			runBacklogOperations(bakery, [{ action: "update", id: worker, status: "done" }], context), /Outstanding/));
		await runBacklogOperations(bakery, [{ action: "update", id: supervisor, assignedTo: "" }], context);
		check("losing the supervisor closes the child's request without rerouting to Inbox", !pending(await bakery.load()).length &&
			(await runBacklogOperations(bakery, reads, context)).every(text => text.includes("closed:") && text.includes("Which platform?")));
		await runBacklogOperations(bakery, [
			{ action: "message", id: worker, text: "Use Linux", needsReply: true },
			{ action: "update", id: worker, status: "dropped" },
			{ action: "update", id: worker, status: "open" },
		], { ...context, interactive: true });
		check("reopening dropped work preserves history but not reply obligations", !pending(await bakery.load()).length &&
			(await get(bakery, worker)).bakery?.threads?.at(-1)?.messages[0]?.text === "Use Linux");

		check("deleting the thread owner cannot erase shared history", await rejects(
			runBacklogOperations(bakery, [{ action: "delete", id: worker }], context), /message history/));
		await mutateTask(bakery, worker, item => item.bakery!.threads!.push({ id: "inbox", kind: "question", messages: [
			{ author: worker, action: "ask", at: item.created, text: "Approve?" },
		] }));
		await runBacklogOperations(bakery, [{ action: "update", id: supervisor, assignedTo: "bakery" }], context);
		check("assigning a supervisor preserves existing human Inbox requests", pending(await bakery.load())[0]?.recipient === "human");

		const deps = new BacklogStore(join(root, "deps"));
		const design = addedId((await runBacklogOperations(deps, [{ action: "add", title: "Design" }], context))[0]);
		const build = addedId((await runBacklogOperations(deps, [{ action: "add", title: "Build", dependsOn: [design] }], context))[0]);
		const ship = addedId((await runBacklogOperations(deps, [{ action: "add", title: "Ship", dependsOn: [build] }], context))[0]);
		const [blockedList, readBuild, , droppedList, , readyList] = await runBacklogOperations(
			deps,
			[
				{ action: "list", blocked: true },
				{ action: "read", id: build },
				{ action: "update", id: design, status: "dropped" },
				{ action: "list", blocked: false },
				{ action: "update", id: design, status: "done" },
				{ action: "list", blocked: false },
			],
			context,
		);
		check(
			"dependencies round-trip, block until done, and appear in list and read output",
			(await get(deps, ship)).dependsOn?.join() === build &&
				blockedList?.includes(`${build} [open, blocked by ${design}] Build`) === true &&
				blockedList.includes(`${ship} [open, blocked by ${build}] Ship`) &&
				!blockedList.includes(`${design} [`) &&
				readBuild?.includes(`depends on (1):\n  ${design} [open] Design\ndependents (1):\n  ${ship} [open, blocked by ${build}] Ship`) === true &&
				droppedList === "no matching backlog items for ~/repos/project" &&
				readyList === `backlog items for ~/repos/project (1):\n${build} [open] Build`,
		);
		check(
			"missing, self, cyclic, and depended-on deletions are rejected",
			(await rejects(runBacklogOperations(deps, [{ action: "add", title: "Orphan", dependsOn: ["zzzzzz"] }], context), /not found/)) &&
				(await rejects(runBacklogOperations(deps, [{ action: "update", id: build, dependsOn: [build] }], context), /cannot depend/)) &&
				(await rejects(runBacklogOperations(deps, [{ action: "update", id: design, dependsOn: [ship] }], context), /cannot depend/)) &&
				(await rejects(runBacklogOperations(deps, [{ action: "delete", id: build }], context), /has dependents/)),
		);

		const legacy = formatItem(await get(deps, ship)).replace("status: open", "status: approved");
		const legacyItem = parseItem(ship, `${legacy}\nMarked approved.\n`);
		check("legacy approval is history, not a writable status", legacyItem.status === "open" && legacyItem.body.endsWith("Marked approved.") &&
			await rejects(runBacklogOperations(deps, [{ action: "update", id: ship, status: "approved" }], context), /status must be/));
		const footer = async () => statusSummary(await deps.load(), "~/repos/project");
		check("footer counts blocked open items", await footer() === "2 · 0");
		await runBacklogOperations(deps, [build, ship].map(id => ({ action: "update", id, status: "in_progress" })), context);
		check("footer counts blocked work in progress", await footer() === "0 · 2");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}

	if (failures > 0) {
		console.error(`\n${failures} check(s) failed`);
		process.exit(1);
	}
	console.log("\nall checks passed");
}

await main();
