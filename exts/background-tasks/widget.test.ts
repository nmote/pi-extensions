import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type { BashJob } from "./bash/jobs.ts";
import { emptyUsage, type SubagentSnapshot } from "./subagents/manager.ts";
import { BackgroundTaskWidget, type CompactTask, renderWidget } from "./widget.ts";

function snapshot(overrides: Partial<SubagentSnapshot> = {}): SubagentSnapshot {
	const usage = emptyUsage();
	usage.totalTokens = 123;
	usage.cost.total = 0.012;
	const totalUsage = emptyUsage();
	totalUsage.totalTokens = 456;
	totalUsage.cost.total = 0.034;
	return {
		id: "abc123", task: "Review tests", taskNumber: 2, cwd: process.cwd(),
		model: "provider/model", thinkingLevel: "high", phase: "model thinking", status: "running",
		startedAt: Date.now(), updatedAt: Date.now(), activity: [], usage, totalUsage,
		contextUsage: { tokens: 2_000, percent: 2, contextWindow: 100_000 }, ...overrides,
	};
}

function harness(mode = "tui", publish?: (tasks: CompactTask[]) => void) {
	const terminal = { rows: 24 };
	let installs = 0;
	let clears = 0;
	let renders = 0;
	let reads = 0;
	let disposals = 0;
	let runs: SubagentSnapshot[] = [];
	let jobs: BashJob[] = [];
	let component: Component | undefined;
	let inspector: Component | undefined;
	const tui = { terminal, requestRender: () => { renders++; } };
	const theme = { fg: (color: string, text: string) => color === "warning" ? `\x1b[33m${text}\x1b[0m` : text };
	const ctx = { mode, cwd: process.cwd(), ui: {
		theme,
		setWidget(_key: string, factory?: (t: typeof tui) => Component, options?: { placement: string }) {
			if (factory) {
				assert.equal(options?.placement, "aboveEditor");
				installs++;
				component = factory(tui);
			} else {
				clears++;
				component = undefined;
			}
		},
		custom(factory: (t: typeof tui, themeArg: typeof theme, kb: unknown, done: () => void) => Component, options?: { overlay?: boolean }) {
			assert.ok(!options?.overlay, "the inline dialog stack gives later approvals priority");
			return new Promise<void>((resolve) => {
				inspector = factory(tui, theme, { matches: (data: string, action: string) => action === `tui.select.${data}` }, () => {
					inspector = undefined;
					disposals++;
					resolve();
				});
			});
		},
	} } as unknown as ExtensionContext;
	const widgetTasks = () => { reads++; return { runs, jobs: jobs.map((job) => ({ ...job })) }; };
	return {
		widget: new BackgroundTaskWidget(ctx, { widgetTasks }, publish), terminal,
		counts: () => ({ installs, clears, renders, reads, disposals }),
		setRuns: (...value: SubagentSnapshot[]) => { runs = value; },
		setJobs: (...value: BashJob[]) => { jobs = value; },
		render: (width: number) => component?.render(width) ?? [],
		inspectRows: (width: number) => inspector!.render(width),
		key: (data: string) => inspector!.handleInput!(data),
	};
}

await test("active widget batches streamed updates, ticks elapsed time, and stops when idle or disposed", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"] });
	const h = harness();
	try {
		h.setRuns(snapshot());
		h.widget.update();
		h.widget.update();
		await Promise.resolve();
		assert.deepEqual(h.counts(), { installs: 1, clears: 0, renders: 0, reads: 1, disposals: 0 });
		assert.deepEqual(h.render(160), [
			"─ Background tasks ".padEnd(160, "─"),
			"◐ abc123 · task 2 · provider/model (high) — Review tests",
			"  0s · $0.012 · 2.0%/100k · model thinking",
		]);
		t.mock.timers.tick(1000);
		assert.equal(h.counts().renders, 1);
		assert.match(h.render(160).join("\n"), /1s · \$0\.012/);

		h.setRuns(snapshot({ phase: "receiving response" }));
		h.widget.update();
		h.widget.update();
		await Promise.resolve();
		assert.equal(h.counts().installs, 1);
		assert.equal(h.counts().renders, 2);
		assert.match(h.render(160).join("\n"), /receiving response/);

		h.setRuns();
		h.widget.update();
		await Promise.resolve();
		assert.deepEqual(h.render(160), []);
		t.mock.timers.tick(1000);
		assert.equal(h.counts().renders, 2);

		h.setRuns(snapshot());
		h.widget.update();
		await Promise.resolve();
		h.widget.update();
		h.widget.dispose();
		await Promise.resolve();
		t.mock.timers.tick(1000);
		assert.equal(h.counts().installs, 2);
		assert.equal(h.counts().clears, 2);
		assert.equal(h.counts().renders, 2);
	} finally { h.widget.dispose(); }

	const rpc = harness("rpc");
	rpc.setRuns(snapshot());
	rpc.widget.update();
	await rpc.widget.inspect();
	rpc.widget.dispose();
	assert.deepEqual(rpc.counts(), { installs: 0, clears: 0, renders: 0, reads: 0, disposals: 0 });
});

await test("worker snapshots sample live activity without sending transcripts or installing UI", async t => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"] });
	const updates: CompactTask[][] = [];
	const h = harness("rpc", tasks => updates.push(JSON.parse(JSON.stringify(tasks))));
	const run = snapshot({ output: "private result", activity: [{ at: 0, message: "private history" }] });
	const job: BashJob = { id: "b1", startedAt: Date.now(), status: "running", command: "build", output: "private line\nstarting" };
	h.setRuns(run);
	h.setJobs(job);
	await Promise.resolve();
	assert.doesNotMatch(JSON.stringify(updates), /private/);
	run.phase = "checking";
	job.output += "\nprogress";
	t.mock.timers.tick(1000);
	await Promise.resolve();
	const lines = renderWidget(updates[1], 100, 24, { fg: (_, text) => text });
	assert.match(lines.join("\n"), /Review tests\n  1s .*checking\n◐ bash b1 — build\n  1s \/ no timeout · progress/);
	h.setRuns();
	h.setJobs();
	h.widget.update();
	await Promise.resolve();
	assert.deepEqual(updates[2], []);
	t.mock.timers.tick(1000);
	h.widget.dispose();
	assert.equal(h.counts().reads, 3);
	assert.equal(h.counts().installs, 0);
});

await test("Bakery waits share the row budget and remain inspectable until cleared", async () => {
	const h = harness();
	const first = "Bakery · abc123 · Waiting for reply · Review tests";
	const second = "Bakery · def456 · Waiting for reply · Build";
	try {
		h.widget.setBakeryWaits([first, second]);
		await Promise.resolve();
		assert.deepEqual(h.render(80).slice(1), [first, second]);
		h.terminal.rows = 10;
		h.setRuns(snapshot({ phase: "waiting for user input" }));
		h.widget.update();
		await Promise.resolve();
		const rows = h.render(30);
		assert.match(stripTerminalSequences(rows[1]!), /^! abc123/);
		assert.equal(rows[2], "2 hidden · /jobs");
		const inspected = h.widget.inspect();
		assert.deepEqual(h.inspectRows(80).slice(1, 3), [first, second]);
		h.setRuns();
		h.widget.setBakeryWaits([second]);
		await Promise.resolve();
		assert.equal(h.inspectRows(80)[1], second);
		h.key("cancel");
		await inspected;
		assert.equal(visibleWidth(h.render(30)[1]!), 30);
		h.widget.setBakeryWaits([]);
		await Promise.resolve();
		assert.deepEqual(h.render(80), []);
	} finally { h.widget.dispose(); }
});

await test("widget condenses whole runs before hiding them and prioritizes approvals", async () => {
	const h = harness();
	try {
		const waiting = snapshot({
			id: "waiting", cwd: "/elsewhere", task: "🧪 検証\n\x1b[31mfix\x1b[0m results",
			phase: "waiting for user approval", activity: [{ at: Date.now(), message: "Approval arrived" }],
		});
		h.setRuns(snapshot(), waiting);
		await Promise.resolve();
		const wide = h.render(160).join("\n");
		assert.match(wide, /\n\x1b\[33m! waiting .* — 🧪 検証 fix results/);
		assert.match(wide, /cwd: \/elsewhere/);
		assert.doesNotMatch(wide, /\x1b\[31m/);
		h.terminal.rows = 16;
		const summaries = h.render(70).slice(1);
		assert.equal(summaries.length, 2);
		assert.match(stripTerminalSequences(summaries[0]!), /^! waiting · \d+s · \$0\.012 · waiting for user approval/);
		assert.match(summaries[1]!, /^◐ abc123 · \d+s · \$0\.012 · model thinking/);

		h.setRuns(...[1, 2, 3, 4].map((id) => snapshot({ id: `agent-${id}` })), waiting);
		h.widget.update();
		await Promise.resolve();
		const narrow = h.render(45);
		assert.equal(narrow.length, 4);
		assert.ok(narrow.every((line) => visibleWidth(line) <= 45));
		assert.match(narrow[1]!, /^\x1b\[33m! waiting/);
		assert.match(narrow[2]!, /^◐ agent-1/);
		assert.equal(narrow[3]!, "3 hidden · /jobs");
	} finally { h.widget.dispose(); }
});

await test("inspection hides the widget, pages through live details, and restores the widget on close", async () => {
	const h = harness();
	h.terminal.rows = 28;
	h.setRuns(snapshot({ sessionFile: "/tmp/saved-session", activity: [{ at: Date.now(), message: "Read final file" }] }), snapshot({ id: "second" }));
	await Promise.resolve();
	assert.ok(h.render(80).length);
	const inspected = h.widget.inspect();
	try {
		assert.deepEqual(h.render(80), []);
		h.terminal.rows = 14;
		const pages: string[] = [];
		for (let i = 0; i < 7; i++) {
			const rows = h.inspectRows(42);
			assert.ok(rows.length <= 7 && rows.every((row) => visibleWidth(row) <= 42));
			pages.push(rows.join("\n"));
			h.key("pageDown");
		}
		const text = pages.join("\n");
		assert.match(text, /Background tasks · 2 running/);
		assert.match(text, /Saved session: \/tmp\/saved-session/);
		assert.match(text, /Read final file/);
		assert.match(text, /second — task 2/);

		h.setRuns(snapshot({ task: "New task" }));
		h.widget.update();
		await Promise.resolve();
		assert.match(h.inspectRows(42).join("\n"), /Background tasks · 1 running/);
		assert.deepEqual(h.render(80), []);
		h.key("cancel");
		await inspected;
		assert.match(h.render(80).join("\n"), /New task/);
	} finally { h.widget.dispose(); }
});

await test("the inspector shows details for both Bash and subagents until Alt+J restores compact rows", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 10_000 });
	const h = harness();
	try {
		const job: BashJob = {
			id: "build", command: "make\n\x1b[31mcheck\x1b[0m", startedAt: 1_000, timeout: 30,
			status: "running", output: "first\r\x1b[2K\x1b[32m編集中\x1b[0m\n\x1b[2K\n",
		};
		h.setJobs(job);
		h.setRuns(snapshot({ startedAt: 2_000 }));
		await Promise.resolve();
		assert.deepEqual(h.render(100).slice(1, 4), [
			"◐ bash build — make check",
			"  9s / 30s timeout · 編集中",
			"◐ abc123 · task 2 · provider/model (high) — Review tests",
		]);
		assert.equal(h.render(100).length, 5);

		h.terminal.rows = 60;
		const inspected = h.widget.inspect();
		const details = h.inspectRows(100).join("\n");
		assert.match(details, /Recent output\n  first\n  編集中/);
		assert.match(details, /123 this task \/ 456 lifetime/);
		h.key("\x1bj");
		await inspected;

		h.terminal.rows = 10;
		assert.equal(h.render(100).length, 3);
		assert.match(h.render(100)[2]!, /^◐ abc123/);
	} finally { h.widget.dispose(); }
});

await test("the inspector pages through recent bash output, polls live output, and refreshes as a job finishes", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"] });
	const h = harness();
	h.terminal.rows = 14;
	const job: BashJob = {
		id: "build", command: "make check", startedAt: Date.now(), status: "running",
		output: "\x1b[31mstarting\x1b[0m\n" + "testing\n".repeat(5) + "last\x07 line\n",
	};
	h.setJobs(job);
	await Promise.resolve();
	assert.ok(h.render(80).length);
	const inspected = h.widget.inspect();
	try {
		assert.deepEqual(h.render(80), []);
		const first = h.inspectRows(42);
		assert.match(first.join("\n"), /Background tasks · 1 bash[\s\S]*Command: make check[\s\S]*Recent output[\s\S]*starting/);
		assert.ok(first.every((row) => !row.includes("\x1b") && visibleWidth(row) <= 42));
		h.key("pageDown");
		assert.match(h.inspectRows(42).join("\n"), /last +line/);

		job.output += "new output\n";
		t.mock.timers.tick(1_000);
		await Promise.resolve();
		h.key("down");
		assert.match(h.inspectRows(42).join("\n"), /new output/);

		h.setJobs({ ...job, status: "completed", endedAt: Date.now() });
		h.widget.update();
		await Promise.resolve();
		h.key("pageUp");
		h.key("up");
		assert.match(h.inspectRows(100).join("\n"), /completed · pending delivery/);
		h.setJobs();
		h.widget.update();
		await Promise.resolve();
		assert.match(h.inspectRows(42).join("\n"), /No active background tasks/);
		h.key("cancel");
		await inspected;
		assert.deepEqual(h.render(80), []);
	} finally { h.widget.dispose(); }
});
