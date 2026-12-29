import assert from "node:assert/strict";
import type { Alternative, Conflict } from "./history.ts";
import {
	conflictChoices,
	conflictKey,
	formatConflict,
	formatConflictWarning,
	formatSyncSummary,
	handleConflicts,
} from "./conflict-ui.ts";
import { SUBAGENT_RUN_ID_ENV, SUBAGENT_TOKEN_ENV } from "../shared/subagent-protocol.ts";

const local: Alternative = {
	accepted: ["local-transaction"],
	values: {
		aa0001: {
			content: "---\ntitle: \"Local\"\nguidance: \"keep \\\\ this\"\nbakery: \"{\\\"reviewed\\\":true}\"\n---\nbody\t\u001b[31mred\u001b[0m\n",
			heads: ["local-head"],
		},
		bb0002: { content: null, heads: ["deleted-head"] },
	},
};
const incoming: Alternative = {
	accepted: ["incoming-transaction"],
	values: {
		aa0001: { content: "---\ntitle: \"Incoming\"\nguidance: \"replace\"\n---\nnew body\n", heads: ["incoming-head"] },
		bb0002: { content: "---\ntitle: \"Restored\"\n---\n", heads: ["restored-head"] },
	},
};
const conflict: Conflict = {
	ids: ["aa0001", "bb0002"],
	reviewed: ["local-transaction", "incoming-transaction"],
	options: [local, incoming],
};

const rendered = formatConflict(conflict);
assert.match(rendered, /aa0001/);
assert.match(rendered, /bb0002/);
assert.match(rendered, /local-transaction/);
assert.match(rendered, /incoming-transaction/);
assert.match(rendered, /guidance/);
assert.match(rendered, /bakery/);
assert.match(rendered, /<deleted>/);
assert.match(rendered, /- title: "Local"/);
assert.match(rendered, /\+ title: "Incoming"/);
assert.ok(!rendered.includes("\u001b"), "terminal escapes must not reach the UI");
assert.ok(rendered.includes("\\u001b"), "terminal escapes must be visible");
assert.ok(rendered.includes("\\t"), "tabs must be visible");
assert.deepEqual(conflictChoices(conflict).map(choice => choice.label), ["Keep local", "Accept incoming", "Defer"]);
const three = { ...conflict, options: [local, incoming, { ...incoming, accepted: ["third-transaction"] }] };
assert.equal(conflictChoices(three)[2]?.label.includes("alternative 3"), true);
assert.notEqual(conflictKey(conflict), conflictKey(three), "changed alternatives must not inherit dismissal");
assert.match(formatConflictWarning([conflict]), /aa0001, bb0002/);
assert.match(formatConflictWarning([conflict]), /\/backlog-conflicts/);
assert.equal(formatSyncSummary({ warnings: [], conflicts: [conflict] }), "Backlog sync: 0 warnings, 1 conflict.");
assert.equal(
	formatSyncSummary({ warnings: ["pending"], conflicts: [conflict, three] }),
	"Backlog sync: 1 warning, 2 conflicts.",
	"summary totals are independent of warning dismissal",
);

function context(choice: string | undefined, events: string[] = []) {
	const notifications: Array<{ text: string; level: string }> = [];
	const selections: Array<{ title: string; options: string[] }> = [];
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			notify: (text: string, level: string) => notifications.push({ text, level }),
			select: async (title: string, options: string[]) => {
				events.push("select");
				selections.push({ title, options });
				return choice;
			},
		},
	} as any;
	return { ctx, events, notifications, selections };
}

{
	const events: string[] = [];
	const { ctx, selections } = context("Accept incoming", events);
	let reported = false;
	const store = {
		load: async () => { events.push("load"); return { conflicts: [conflict] }; },
		resolve: async (expected: Conflict, option: Alternative) => {
			events.push("resolve");
			assert.strictEqual(expected, conflict);
			assert.strictEqual(option, incoming);
			return { warnings: ["1 pending export"], conflicts: [] };
		},
	};
	await handleConflicts("", ctx, store, { onReport: () => { events.push("report"); reported = true; } });
	assert.deepEqual(events, ["load", "select", "resolve", "report"]);
	assert.equal(reported, true);
	assert.match(selections[0]!.title, /Reviewed transactions/);
	assert.deepEqual(selections[0]!.options, ["Keep local", "Accept incoming", "Defer"]);
}

{
	const { ctx, notifications } = context("Keep local");
	let reported = false;
	const store = {
		load: async () => ({ conflicts: [conflict] }),
		resolve: async () => { throw new Error("Conflict changed; reopen /backlog-conflicts"); },
	};
	await handleConflicts("", ctx, store, { onReport: () => { reported = true; } });
	assert.equal(reported, false);
	assert.match(notifications.at(-1)!.text, /Conflict was not resolved: Conflict changed/);
}

{
	const events: string[] = [];
	const { ctx } = context("Defer", events);
	let deferred: Conflict | undefined;
	let resolutions = 0;
	const store = {
		load: async () => ({ conflicts: [conflict] }),
		resolve: async () => { resolutions++; return { warnings: [], conflicts: [] }; },
	};
	await handleConflicts("", ctx, store, { onDefer: value => { deferred = value; } });
	await handleConflicts("", context(undefined).ctx, store);
	assert.strictEqual(deferred, conflict);
	assert.equal(resolutions, 0, "Defer and cancellation must not write a resolution");
}

{
	const { ctx, notifications } = context("Keep local");
	let loads = 0;
	const store = {
		load: async () => { loads++; return { conflicts: [conflict] }; },
		resolve: async () => { throw new Error("must not resolve"); },
	};
	await handleConflicts("aa0001", ctx, store);
	assert.equal(loads, 0, "command arguments are not a resolution interface");
	assert.match(notifications.at(-1)!.text, /Usage/);
	const previousWorker = process.env.BAKERY_ID;
	const previousToken = process.env[SUBAGENT_TOKEN_ENV];
	const previousRun = process.env[SUBAGENT_RUN_ID_ENV];
	try {
		process.env.BAKERY_ID = "aa0001";
		await handleConflicts("", ctx, store);
		delete process.env.BAKERY_ID;
		process.env[SUBAGENT_TOKEN_ENV] = "child";
		await handleConflicts("", ctx, store);
		delete process.env[SUBAGENT_TOKEN_ENV];
		process.env[SUBAGENT_RUN_ID_ENV] = "child";
		await handleConflicts("", ctx, store);
		delete process.env[SUBAGENT_RUN_ID_ENV];
		await handleConflicts("", { ...ctx, hasUI: true, mode: "rpc" }, store);
		assert.equal(loads, 0, "workers, subagents, and non-TUI contexts must be rejected before reading or resolving");
		assert.match(notifications.at(-1)!.text, /TUI/);
		assert.equal(notifications.filter(entry => entry.level === "error").length, 5);
	} finally {
		if (previousWorker === undefined) delete process.env.BAKERY_ID;
		else process.env.BAKERY_ID = previousWorker;
		if (previousToken === undefined) delete process.env[SUBAGENT_TOKEN_ENV];
		else process.env[SUBAGENT_TOKEN_ENV] = previousToken;
		if (previousRun === undefined) delete process.env[SUBAGENT_RUN_ID_ENV];
		else process.env[SUBAGENT_RUN_ID_ENV] = previousRun;
	}
	const errors: string[] = [];
	const originalError = console.error;
	console.error = (text: unknown) => errors.push(String(text));
	try {
		await handleConflicts("", { ...ctx, hasUI: false, mode: "print" }, store);
	} finally {
		console.error = originalError;
	}
	assert.equal(loads, 0);
	assert.match(errors.at(-1)!, /TUI/);
}
