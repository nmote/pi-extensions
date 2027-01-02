import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, formatSkillsForPrompt, loadSkills } from "@earendil-works/pi-coding-agent";
import backlog from "../exts/backlog/index.ts";
import type { BacklogItem } from "../exts/backlog/store.ts";
import { assignment, workerInstructions } from "./prompt.ts";

const cwd = mkdtempSync(join(tmpdir(), "bakery-prompt-"));
try {
	const id = "abcdef";
	Object.assign(process.env, { BAKERY_ID: id, BAKERY_MODE: "task", BAKERY_DELIVERY: "pr", PI_BACKLOG_DIR: cwd });
	const handlers = new Map<string, Function>();
	backlog({
		on: (name: string, handler: Function) => handlers.set(name, handler),
		registerCommand() {}, registerTool() {}, events: { on() {} },
	} as unknown as ExtensionAPI);
	const { skillPaths } = await handlers.get("resources_discover")!({}, { mode: "rpc" });
	const { skills } = loadSkills({ cwd, agentDir: cwd, skillPaths, includeDefaults: false });
	const advertised = formatSkillsForPrompt(skills);
	assert.match(advertised, /pr-supervision/);
	assert.match(advertised, /checkpoint/);
	assert.doesNotMatch(workerInstructions(false), /pr-supervision/);
	assert.doesNotMatch(workerInstructions(true), /stackCiWait|Never land, mark ready/);

	// Check the scenarios available to the worker, not model compliance.
	const policy = readFileSync(skills.find(skill => skill.name === "pr-supervision")!.filePath, "utf8");
	assert.match(policy, /Autonomous:.*agreeable actionable human feedback without requesting a grant.*no prescribed fix.*choose/);
	assert.match(policy, /Supervised:.*before substantive action require a current matching grant/);
	assert.match(policy, /Both modes:.*privately escalate before implementing an alternative or replying with pushback.*cache a lookup/);
	assert.match(policy, /supervised PRs.*fresh transition signoff.*resume autonomous delivery within the decision without new routine grants/);
	assert.match(policy, /Autonomous draft.*optional CI is running, wait.*mark ready and merge or enqueue without waiting for a review/);
	assert.match(policy, /personally replies.*without another grant.*resolved.*neither.*edits A.*own authorization.*top-level comment/);
	assert.match(policy, /26 hours old.*queued target or with its tip included.*refresh even if one job/);
	assert.match(policy, /Two flake retries.*before restart.*Don't retry a third/);
	assert.match(policy, /#12 still testing.*clock for #10.*expires.*merge through #11.*lacks approval.*only #10/);

	assert.match(policy, /If queued, promptly attempt protective dequeue.*disable it even without a queue entry/);
	assert.match(policy, /Stop before a held PR.*every.*affected PR/);

	const url = "https://github.com/org/repo/pull/10";
	const item: BacklogItem = {
		id, repos: [cwd], title: "Feature", body: "", status: "in_progress", assignedTo: "bakery", created: "", updated: "",
		bakery: { pullRequests: [{ url, repository: "org/repo", number: 10 }], supervision: [{
			url, merge: "main", deadline: Date.UTC(2027, 0, 1),
			feedback: [{ url: `${url}#issuecomment-1`, author: "reviewer", version: "edit-2" }],
		}] },
	};
	const snapshot = { items: new Map([[id, { item, revision: "1" }]]), errors: new Map() };
	for (const prompt of [assignment(item, snapshot, { text: "" }, "pr"),
		assignment(item, snapshot, { text: "" }, "pr", "continue", { reason: "Waiting", wake: "pr" })]) {
		assert.match(prompt, /supervised \(legacy, frozen\)/);
		assert.ok(prompt.includes(url));
		assert.match(prompt, /ready: — .*merge: authorized into main/);
		assert.match(prompt, /pending.*edit-2/);
		assert.match(prompt, /2027-01-01T00:00/);
	}

	item.bakery = { policy: { mode: "autonomous", source: "repository" } };
	assert.match(assignment(item, snapshot, { text: "" }, "pr"), /autonomous \(frozen, repository\)/);
	item.bakery.pullRequests = [{ url, repository: "org/repo", number: 10 }];
	item.bakery.supervision = [{ url, binding: { target: "release" } }];
	const resumed = assignment(item, snapshot, { text: "" }, "pr", "continue");
	assert.match(resumed, /autonomous \(frozen, repository\)/);
	assert.match(resumed, /AUTONOMOUS .*ready: authorized .*merge: authorized into release/);
	item.bakery.supervision[0].mergeHold = { reason: "check package", since: 0, nextCheck: 600000 };
	assert.match(assignment(item, snapshot, { text: "" }, "pr", "continue"), /ready: authorized .*merge: —\nWorker merge hold .*check package/);
} finally { rmSync(cwd, { recursive: true, force: true }); }
