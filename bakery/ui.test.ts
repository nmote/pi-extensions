import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcessTerminal, stripTerminalSequences, TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import type { Conflict } from "../exts/backlog/history.ts";
import { type BacklogItem, BacklogStore, formatItem } from "../exts/backlog/store.ts";
import { ownedPR } from "../exts/backlog/supervision.ts";
import { mutateTask } from "../exts/backlog/task.ts";
import { ask, respond } from "../exts/backlog/threads.ts";
import { activity, endSession, startSession } from "./app.ts";
import { GitHubAuth } from "./github.ts";
import { type App, type Run, schedule, type View } from "./model.ts";
import { ensurePolicyFile, policy } from "./policy.ts";
import { PRMonitor } from "./pr-monitor.ts";
import { formatQuestion } from "./protocol.ts";
import { Dashboard as Screen } from "./ui.ts";
import { DashboardModel } from "./dashboard.ts";
import { tasks } from "./views.ts";

class Dashboard extends Screen {
	constructor(app: App, tui: TuiAltScreen, quit: () => void) {
		const model = new DashboardModel(app);
		super({ frame: interest => structuredClone(model.frame(interest)), command: command => model.command(command) }, tui, quit);
	}
}

const dir = await mkdtemp(join(tmpdir(), "bakery-ui-"));
try {
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
	ensurePolicyFile();
	const store = new BacklogStore(dir);
	const root: BacklogItem = {
		id: "aaaaaa", title: "Bread 🍞", repos: [dir], body: "plan", assignedTo: "bakery", status: "open",
		created: "0", updated: "0", guidance: "inherited",
	};
	const child = { ...root, id: "bbbbbb", title: "Toast", parent: root.id, assignedTo: "other", guidance: "" };
	const thread = ask(child, formatQuestion("Allow this?", "First line\nSecond line", "Wait."), "guidance_change");
	await store.commit(new Map([[root.id, formatItem(root)], [child.id, formatItem(child)]]), []);
	const snapshot = await store.load();
	const errors = new Map<string, string>();
	const view: View = { snapshot, costs: new Map(), errors, warnings: [], conflicts: [], ...schedule(snapshot, errors), recent: [], stopping: false, globalPaused: false, survivors: new Map(),
		active: [{ id: root.id, session: "first", model: "test-model", started: Date.now() - 60000, tokens: 42,
			activity: [] }] };
	{
		const items = new Map(snapshot.items);
		function add(id: string, status: BacklogItem["status"], updated: string, parent?: string) {
			items.set(id, { item: { ...root, id, status, updated, parent }, revision: "" });
		}
		const dates = Array.from({ length: 11 }, (_, i) => String(i + 10));
		for (const date of dates) {
			add(`done${date}`, "done", date);
			add(`leaf${date}`, "done", date, root.id);
		}
		add("hidden", "done", "99", "done10");
		add("active", "in_progress", "0", "hidden");
		add("worker", "in_progress", "9");
		add("drop01", "dropped", "0");
		add("recent", "open", "5", "drop01");
		add("drop02", "dropped", "0", root.id);
		add("nested", "in_progress", "0", "drop02");
		add("zzzzzz", "open", "5", root.id);
		add("cccccc", "open", "5", root.id);
		const rows = tasks({ ...view, snapshot: { ...snapshot, items } }, new Set([root.id]));
		const newest = dates.reverse();
		assert.deepEqual(rows.map(row => row.id), [
			"active", "worker", "recent", root.id,
			"nested", "cccccc", "zzzzzz", child.id, ...newest.map(date => `leaf${date}`),
			...newest.slice(0, 10).map(date => `done${date}`),
		]);
		assert.equal(rows.find(row => row.id === "nested")?.parent, root.id);

		const costs = new Map([[root.id, 1], ["drop02", 0.0004], ["nested", 0.0004], ["leaf10", 2], [child.id, 0]]);
		function task(id: string) {
			return tasks({ ...view, costs, snapshot: { ...snapshot, items } }, new Set([root.id])).find(row => row.id === id)!;
		}
		assert.match(task(root.id).label, /^   \$3\.00  ▾/);
		const collapsed = tasks({ ...view, costs, snapshot: { ...snapshot, items } }, new Set()).find(row => row.id === root.id)!;
		assert.deepEqual(collapsed.detail(), task(root.id).detail());
		const summary = collapsed.detail().map(entry => typeof entry === "string" ? entry : entry.text);
		assert(summary.includes("$3.001 · $1.000 direct · $2.001 descendants"));
		assert(summary.includes("███████░░░ 11/14"));
		assert(summary.includes("11 done · 1 open · 2 queued"));
		assert.match(task(child.id).label, /^   \$0\.00    ·/);
		assert.match(task("worker").label, /—/);
		items.get("drop02")!.item.parent = "worker";
		assert.match(task(root.id).label, /\$3\.00 /);
		assert.match(task("worker").label, /\$0\.00 /);
		assert(task("worker").detail().some(entry => typeof entry !== "string" && entry.text === "$0.001 · — direct · $0.001 descendants"));
	}
	{
		const items = new Map(snapshot.items);
		for (const id of ["small1", "absent"]) items.set(id, { item: { ...root, id }, revision: "" });
		const costs = new Map([[root.id, 12345.674], [child.id, 0.004], ["small1", 1.2]]);
		const rows = tasks({ ...view, costs, snapshot: { ...snapshot, items } }, new Set());
		assert.deepEqual(rows.map(row => row.label.split("  Bread")[0]), [
			"$12345.68  ▸ #aaaaaa",
			"        —  · #absent",
			"    $1.20  · #small1",
		]);
	}
	let [run] = view.active;
	function start(toolCallId: string, toolName: string) {
		activity(run, { type: "tool_execution_start", toolCallId, toolName, args: { path: toolCallId } });
	}
	function end(toolCallId: string, toolName: string, text: string, isError = false) {
		activity(run, { type: "tool_execution_end", toolCallId, toolName, isError, result: { content: [{ type: "text", text }] } });
	}
	const actions: string[] = [];
	const app: App = {
		store, prs: new PRMonitor(store, () => {}), view: () => view, subscribe: () => () => {}, quit: async () => { actions.push("quit"); },
		interrupt: id => actions.push(`interrupt ${id}`), retry: id => actions.push(`retry ${id}`),
		toggleGlobalPause() { view.globalPaused = !view.globalPaused; },
		async setPaused(id, paused) {
			const item = view.snapshot.items.get(id)!.item;
			item.bakery ??= {};
			if (paused) item.bakery.pausedAt = new Date().toISOString();
			else delete item.bakery.pausedAt;
		},
	};
	let height = 24;
	const tui = new TuiAltScreen(new class extends ProcessTerminal {
		get rows() { return height; }
	}());
	tui.requestRender = () => {};
	{
		const prs = new BacklogStore(join(dir, "prs"));
		const local = { ...view, snapshot: await prs.load(), missingPolicies: new Set<string>(), blockers: new Map<string, string>() };
		const ref = (number: number, repository = "org/a") => ({ number, repository, url: `https://github.com/${repository}/pull/${number}` });
		let calls = 0, round = 0;
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const monitor = new PRMonitor(prs, () => {}, async ({ number, repository }) => {
			calls++;
			if (round === 1) await gate;
			if (round === 2) throw new GitHubAuth();
			if (round === 1 && number === 3) throw new Error("offline");
			const updatedAt = round && repository === "org/b" ? "2026-03-01T00:00:00Z" : number === 3 ? "2026-02-01T00:00:00Z" : "2026-01-01T00:00:00Z";
			return {
				state: number === 4 || round === 3 && number === 3 ? "CLOSED" : number === 5 ? "MERGED" : "OPEN",
				title: `${repository} title ${number}`, updatedAt, fetched: Date.now(), head: "abc", headRef: "branch", target: "main",
				isDraft: number === 3, review: "changes requested", mergeable: "conflicting", threads: 2,
				ci: number === 3 ? "success" : "unknown", approvalsSatisfied: number === 1,
			};
		});
		const screen = new Dashboard({ ...app, store: prs, prs: monitor, view: () => local }, tui, () => {});
		const render = () => stripTerminalSequences(screen.render(110).join("\n"));
		async function settle() {
			for (let i = 0; i < 500 && render().includes("Refreshing GitHub"); i++) await new Promise(resolve => setTimeout(resolve, 10));
			assert.doesNotMatch(render(), /Refreshing GitHub|Refresh failed/);
			local.snapshot = await prs.load();
		}
		render();
		await screen.handleInput("\x1b[Z");
		await settle();
		assert.match(render(), /No open pull requests/);
		const owner = { ...root, bakery: { pullRequests: [ref(1, "org/b"), ref(2), ref(1), ref(3), ref(4), ref(5)] } };
		await prs.commit(new Map([[root.id, formatItem(owner)], ["cccccc", formatItem({ ...owner, id: "cccccc", status: "done", bakery: { pullRequests: [ref(9)] } })]]), []);
		local.snapshot = await prs.load();
		await screen.handleInput("r");
		await settle();
		const initial = render();
		assert.match(initial, /GitHub snapshot .*ago.*\n› #3 draft R! M– .*CI:success.*\n  #1 ready R– M! .*CI:unknown.*org\/a.*\n  #2 .*\n  #1 .*org\/b.*\n─/);
		assert.match(initial, /Review: changes requested · Unresolved threads: 2\nMergeability: conflicting/);
		assert.match(initial, /Worker: running/);
		local.active = [];
		screen.tick();
		assert.match(render(), /#aaaaaa queued .*\n[\s\S]*Worker: queued/);
		assert.equal(calls, 6);
		const url = ref(3).url;
		async function reload() {
			local.snapshot = await prs.load();
			return ownedPR(local.snapshot.items.get(root.id)!.item, url);
		}
		await mutateTask(prs, root.id, item => {
			ownedPR(item, url).feedback = [
				{ url: `${url}#discussion_r1`, author: "alice", version: "v1", thread: "line" },
				{ url: `${url}#issuecomment-2`, author: "bob", version: "v2", granted: true },
			];
		});
		await reload();
		assert.match(render(), /F!1\/✓1/);
		await screen.handleInput("f");
		assert.match(render(), /Grant.*1 pending[\s\S]*org\/a#3[\s\S]*@alice.*#discussion_r1\nVersion: "v1"/);
		assert.doesNotMatch(render(), /@bob/);
		await screen.handleInput("n");
		assert.equal((await reload()).feedback![0].granted, undefined);
		render();
		await mutateTask(prs, root.id, item => { ownedPR(item, url).feedback![0].version = "edited"; });
		await reload(); // The selection hasn't rendered the edit yet.
		await screen.handleInput("f");
		assert.match(render(), /Version: "v1"/);
		await screen.handleInput("y");
		assert.match(render(), /scope changed/);
		await screen.handleInput("m");
		assert.match(render(), /Grant permission to merge into main/);
		monitor.entries = structuredClone(monitor.entries);
		await screen.handleInput("y");
		assert.match(render(), /Stale or unknown target/);
		assert.equal((await reload()).merge, undefined);
		await screen.handleInput("m");
		render();
		await screen.handleInput("y");
		const granted = await reload();
		assert.equal(granted.merge, "main");
		assert.equal(granted.ready, undefined);
		round++;
		await screen.handleInput("r");
		assert.match(render(), /[◐◓◑◒] Refreshing GitHub….*\n› #3 draft/);
		await screen.handleInput("\t");
		assert.match(render(), /\[Tasks/);
		await screen.handleInput("\x1b[Z");
		assert.match(render(), /Refreshing GitHub…/);
		release();
		await settle();
		assert.equal(calls, 11);
		assert.match(render(), /1 failed.*\n  #1 .*org\/b.*\n› STALE #3 draft[\s\S]*offline/);
		await screen.handleInput("a");
		assert.match(render(), /Stale or unknown target/);
		await screen.handleInput("x");
		assert.match(render(), /Revoke.*1 granted[\s\S]*@bob.*#issuecomment-2/);
		assert.doesNotMatch(render(), /@alice/);
		await screen.handleInput("y");
		assert.equal((await reload()).feedback![1].granted, undefined);
		round++;
		await mutateTask(prs, root.id, item => { item.bakery!.pullRequests!.push(ref(6)); });
		await reload();
		await screen.handleInput("r");
		await settle();
		assert.match(render(), /6 failed[\s\S]*STALE #3 draft[\s\S]*FAILED #6 unknown .*CI:\? \? T:\?/);
		round++;
		await screen.handleInput("\t");
		assert.match(render(), /GitHub authentication failed/);
		await screen.handleInput("\x1b[Z");
		assert.match(render(), /6 failed/);
		assert.equal(monitor.refreshing, false);
		await screen.handleInput("r");
		await settle();
		assert.match(render(), /› #1 ready[\s\S]*https:\/\/github.com\/org\/b\/pull\/1/);
		assert.doesNotMatch(render(), /STALE|FAILED|#3 draft|GitHub authentication failed/);
		const selected = ref(1, "org/b").url;
		await mutateTask(prs, root.id, item => {
			ownedPR(item, selected).feedback = [1, 2].map(n => ({ url: `${selected}#issuecomment-${n}`, author: "alice", version: `v${n}` }));
		});
		await reload();
		render();
		await screen.handleInput("f");
		assert.match(render(), /Grant.*2 pending[\s\S]*v1[\s\S]*v2/);
		await screen.handleInput("y");
		await reload();
		assert.match(render(), /› #1 ready .*F!0\/✓2/);

		await mutateTask(prs, root.id, item => {
			item.bakery = { ...item.bakery, branch: "topic", base: "sha", policy: { mode: "autonomous", source: "repository" } };
			ownedPR(item, selected).mergeHold = { reason: "check rollout", since: 0, lastAttempt: 1000, nextCheck: 601000 };
			for (const pr of item.bakery!.supervision!) pr.binding = { target: pr.url === selected ? "stack" : "main" };
		});
		await reload();
		assert.match(render(), /› #1 ready AUTONOMOUS ! TARGET HOLD[\s\S]*AUTONOMOUS · org\/b#1[\s\S]*Intended: stack · Current: main\nUnexpected target. Merge suspended\.[\s\S]*m accept target/);
		assert.match(render(), /MERGE HOLD[\s\S]*check rollout[\s\S]*Last verification attempt: 1970-01-01T00:00:01[\s\S]*Next check: 1970-01-01T00:10:01/);
		assert.doesNotMatch(render(), /grant|revoke|a ready|m merge|F!/);
		for (const key of ["a", "f", "x"]) {
			await screen.handleInput(key);
			assert.match(render(), /Action unavailable/);
		}
		await screen.handleInput("m");
		assert.match(render(), /Accept main as the autonomous merge destination for org\/b#1/);
		await screen.handleInput("n");
		await reload();
		assert.match(render(), /Intended: stack/);
		await mutateTask(prs, root.id, item => {
			ownedPR(item, selected).binding!.prerequisite = { url: ref(2, "org/b").url, destination: "main" };
		});
		await reload();
		assert.match(render(), /Prerequisite merge unverified. Merge suspended/);
		await screen.handleInput("m");
		assert.match(render(), /Accept main/);
		await screen.handleInput("y");
		await reload();
		assert.match(render(), /Intended: main · Current: main/);
		assert.doesNotMatch(render(), /TARGET HOLD|Merge suspended|m accept/);
		await screen.handleInput("m");
		assert.match(render(), /Action unavailable/);
	}
	let screen = new Dashboard(app, tui, () => void app.quit());
	const frame = (width = 90) => {
		const lines = screen.render(width);
		assert(lines.every(s => visibleWidth(s) <= width && !s.includes("\x1b]52")));
		return lines.map(s => stripTerminalSequences(s)).join("\n");
	};
	async function press(...keys: string[]) {
		for (const key of keys) {
			await screen.handleInput(key);
			frame();
		}
		return frame();
	}
	const conflict: Conflict = { ids: [root.id], reviewed: ["tx"], options: [
		{ accepted: ["tx"], values: { [root.id]: { content: null, heads: ["tx"] } } },
	] };
	const missing = view.missingPolicies;
	view.missingPolicies = new Set();
	view.warnings = ["Export pending"];
	view.conflicts = [conflict];
	assert.match(frame(), /Export pending/);
	assert.match(frame(), /Unresolved backlog conflicts affect aaaaaa/);
	assert.doesNotMatch(await press("d"), /Export pending|Unresolved backlog conflicts/);
	view.conflicts = [{ ...conflict, options: [{ ...conflict.options[0], accepted: ["changed"] }] }];
	assert.match(frame(), /Unresolved backlog conflicts affect aaaaaa/, "changed alternatives reappear");
	view.warnings = [];
	view.conflicts = [];
	view.missingPolicies = missing;
	assert.match(frame(), /Choose delivery policy/);
	assert(frame().includes(dir));
	assert.match(await press("2"), /Enter saves pr/);
	assert.match(await press("\x1b"), /r retry/);
	assert.doesNotMatch(await press("p"), /Choose delivery policy|p policy/);
	assert.throws(() => policy(dir), /Missing delivery policy/);
	screen = new Dashboard(app, tui, () => void app.quit());
	assert.match(frame(), /Choose delivery policy/);
	assert.match(await press("1", "\r"), /Saved local policy/);
	assert.equal(policy(dir), "local");
	Object.assign(view, schedule(snapshot, errors));
	assert.doesNotMatch(frame(), /Toast|Choose delivery policy/);
	{
		function checkFooter() {
			for (const width of [120, 20]) assert.match(frame(width), /  \? help$/);
		}
		checkFooter();
		const selected = await press("l", "j");
		const tasksHelp = await press("?");
		assert.match(tasksHelp, /Tasks help[\s\S]*e +Edit evaluator guidance[\s\S]*Shift-Tab/);
		assert.doesNotMatch(tasksHelp, /delivery policy/);
		height = 6;
		for (let i = 0; i < 80; i++) {
			const help = frame(20);
			assert(help.split("\n").length <= height);
			if (help.includes("Toggle help")) break;
			await screen.handleInput("j");
		}
		assert.match(frame(20), /Toggle help/);
		height = 24;
		assert.equal(await press("\t", "k", "q", "?"), selected);
		await press("k", "h");
		for (const pattern of [/Inbox help\na \/ Enter/, /Workers help\nx +Interrupt/, /PRs help\nr +Reload/]) {
			await press("\t");
			checkFooter();
			assert.match(await press("?"), pattern);
			await press("\x1b");
		}
		await press("\t", "?", "\x03", "\x1b");
		assert.deepEqual(actions.splice(0), ["quit"]);
	}
	{
		view.snapshot = structuredClone(snapshot);
		const task = view.snapshot.items.get(root.id)!.item;
		const dependency = view.snapshot.items.get(child.id)!.item;
		dependency.title = "Toast\x1b]52;unsafe";
		task.dependsOn = [child.id];
		view.active = [];
		Object.assign(view, schedule(view.snapshot, errors));
		assert.match(frame(), /Status +Waiting\nBlocked +Depends on #bbbbbb Toast \]52;unsafe \(open\)/);
		assert.match(frame(31), /Blocked   Depends on #bbbbbb\n {10}Toast \]52;unsafe \(\.\.\.\nProgress/);
		assert.doesNotMatch(frame(), /plan|Allow this\?/);
		errors.set(root.id, "rebase failed");
		Object.assign(view, schedule(view.snapshot, errors));
		assert.match(frame(), /Status +Error\nError +rebase failed/);
		assert.match(await press("r"), /Retry #aaaaaa\?  y yes · n\/Esc cancel/);
		await press("n", "y", "r");
		errors.set(root.id, "another failure");
		await press("y", "r");
		view.recent = [{ ...run, outcome: "another failure" }];
		await press("y", "r");
		view.recent.unshift({ ...view.recent[0], started: run.started + 1 });
		await press("y", "r");
		assert.deepEqual(actions, []);
		await press("y");
		assert.deepEqual(actions.splice(0), ["retry aaaaaa"]);
		view.recent = [];
		view.errorVersions = new Map([[root.id, 1]]);
		frame();
		await press("r");
		view.errorVersions.set(root.id, 2);
		assert.match(await press("y"), /error changed/);
		assert.deepEqual(actions, []);
		errors.clear();
		task.status = "done";
		task.updated = new Date(Date.now() - 3.5 * 3600000).toISOString();
		const delivery = { repo: dir, at: "2020-01-01", summary: "history", validation: "checks", branch: "main", commit: "123456789abc" };
		task.bakery = { branch: "work", deliveries: [{ ...delivery, commit: "abcdef" }, delivery] };
		dependency.status = "dropped";
		Object.assign(view, schedule(view.snapshot, errors));
		assert.match(frame(), /Policy +PR supervision[\s\S]*supervised \(legacy, frozen\)/);
		assert.match(frame(), /Status +Done[\s\S]*Branch +main\nCommit +12345678\nUpdated +3h ago/);
		assert.doesNotMatch(frame(), /Progress|Children|history|checks|abcdef|Blocked/);
		view.snapshot = snapshot;
		view.active = [run];
		Object.assign(view, schedule(snapshot, errors));
	}
	{
		height = 27;
		const items = new Map([[root.id, { item: { ...root, title: "🍞".repeat(100) }, revision: "" }]]);
		for (let i = 1; i <= 20; i++) {
			const id = `leaf${String(i).padStart(2, "0")}`;
			items.set(id, { item: { ...child, id }, revision: "" });
		}
		const state = { ...view, snapshot: { ...snapshot, items }, errors: new Map<string, string>(), blockers: new Map<string, string>() };
		const tree = new Dashboard({ ...app, view: () => state }, tui, () => {});
		async function select(key: string, id: string) {
			await tree.handleInput(key);
			const lines = tree.render(48).map(line => stripTerminalSequences(line));
			assert.equal(lines.length, height);
			assert.equal(lines.indexOf("─".repeat(48)), 10);
			assert(lines.slice(1, 10).find(line => line.startsWith("›"))?.includes(`#${id}`));
			assert(lines[11].startsWith(`#${id} `));
			return lines;
		}
		tree.render(48);
		assert.match((await select("\x1b[6~", root.id))[11], /\.\.\.$/);
		await select("l", root.id);
		await select("\x04", "leaf05");
		await select("\x1b[6~", "leaf14");
		await select("\x1b[6~", "leaf20");
		await select("\x15", "leaf15");
		await select("\x1b[5~", "leaf06");
		await select("\x1b[5~", root.id);
		for (const width of [12, 22]) {
			const indent = width === 12 ? "" : " ".repeat(10);
			for (const expected of [[], ["try later"], ["try again", "next week"]]) {
				const reason = expected.join(" ");
				if (reason) state.blockers.set(root.id, reason);
				else state.blockers.delete(root.id);
				const rows = tree.render(width).map(line => stripTerminalSequences(line));
				assert.equal(rows.length, height);
				assert.equal(rows.indexOf("─".repeat(width)), 10);
				const values = rows.slice(13).map(line => line.slice(indent.length));
				assert.deepEqual(values.slice(0, expected.length), expected);
				if (expected.length === 2) assert.equal(rows[14], indent + "next week");
				assert.match(values[expected.length], /^░/);
			}
		}
		height = 9;
		state.errors.set(root.id, "failure\n" + "x".repeat(100));
		state.blockers.set(root.id, "blocked by policy");
		const short = tree.render(32).map(line => stripTerminalSequences(line));
		assert.equal(short.length, height);
		assert.match(short[1], /^› .*#aaaaaa/);
		assert.match(short.slice(5, 8).join("\n"), /^Status +Error\nError +failure x+\.\.\.\nBlocked +blocked by policy$/);
		height = 24;
	}
	{
		const items = new Map(snapshot.items);
		for (const status of ["in_progress", "done"] as const) {
			items.set(status, { item: { ...root, id: status, status, title: "🍞".repeat(100) }, revision: "" });
		}
		const dashboard = new Dashboard({ ...app, view: () => ({ ...view, snapshot: { ...snapshot, items } }) }, tui, () => {});
		assert.match(stripTerminalSequences(dashboard.render(90)[0]), /\[Tasks 2\]/);
		for (const width of [90, 12]) {
			const rows = dashboard.render(width).slice(1, 4);
			assert(rows.every(line => visibleWidth(line) <= width));
			assert.deepEqual(rows.map(line => stripTerminalSequences(line).slice(0, 8)), ["› ◐ WIP ", "  ○ OPEN", "  ✓ DONE"]);
		}
	}
	{
		view.snapshot = structuredClone(snapshot);
		view.snapshot.items.get(child.id)!.item.assignedTo = "bakery";
		view.active = [{ ...run, id: child.id }];
		assert.match(await press(" ", "\r"), /Pause #aaaaaa\?/);
		assert.match(await press("n"), /Space pause/);
		assert.match(await press(" ", "y"), /#aaaaaa  Pausing/);
		assert.match(await press("l"), /\[Tasks 1\]   Inbox 1 ! GUIDANCE   Workers 1/);
		view.snapshot.items.get(root.id)!.item.assignedTo = "other";
		assert.match(await press("l"), /#bbbbbb  Pausing via #aaaaaa/);
		view.active = [];
		assert.match(frame(), /#aaaaaa  Paused.*\n.*#bbbbbb  Paused via #aaaaaa/);
		assert.doesNotMatch(frame(), /queued/);
		assert.match(await press("j", " ", "y"), /Space resume/);
		assert.match(await press("k", " "), /Resume #aaaaaa\?/);
		assert.match(await press("\x1b"), /Space resume/);
		assert.match(await press(" ", "y"), /#bbbbbb  Paused · Toast/);
		assert.doesNotMatch(await press(" ", "y"), /Paused/);
		assert.match(frame(), /\[Tasks 1\]/);
		view.snapshot.items.get(child.id)!.item.status = "dropped";
		view.recent = [{ ...run, id: child.id, ended: Date.now() }];
		assert.match(frame(), /\[Tasks 0\]   Inbox 1 ! GUIDANCE   Workers 0/);
		view.recent = [];
		view.snapshot = snapshot;
		view.active = [run];
		frame();
	}
	assert.match(await press("g", "e"), /Guidance #aaaaaa/);
	assert.match(await press("x", "\x1b"), /Discard guidance #aaaaaa\?/);
	assert.match(await press("y", "l", "j"), /Toast.*other/);
	assert.match(await press("e"), /Inherited from #aaaaaa/);
	assert.match(await press("x", "\x13"), /Guidance saved/);
	assert.equal((await store.load()).items.get(child.id)?.item.guidance, "x");
	await press("e", "\x7f", "\x13");
	const cleared = (await store.load()).items.get(child.id)!.item;
	assert.ok(!cleared.guidance);
	assert.deepEqual(cleared.bakery?.threads, child.bakery?.threads);
	assert.match(await press("\t"), /Allow this\?\n\nContext:\nFirst line\nSecond line\n\nRecommendation:\nWait\./);
	assert.match(await press("e"), /Inherited from #aaaaaa/);
	assert.match(await press("q", "\r", "y", "\x1b"), /Discard guidance #bbbbbb\?/);
	assert.match(await press("n", "\x13"), /Reply separately/);
	assert.equal((await store.load()).items.get(child.id)?.item.guidance, "q\ny");
	assert.doesNotMatch(await press("e", "x", "\x7f", "\x1b"), /Discard|Guidance #bbbbbb/);
	assert.doesNotMatch(await press("a", "\x1b"), /Discard|Reply to/);
	assert.match(await press("a", "n", "\x03", "\x1b"), /Discard reply #bbbbbb\?/);
	await press("\x03", "\x1b");
	assert.deepEqual(actions.splice(0), ["quit", "quit"]);
	await mutateTask(store, child.id, (item, current) => {
		respond(current, child.id, thread.id, 1, "human", "answer", "first");
		ask(item, "Another?", "guidance_change", thread.id);
	});
	assert.match(await press("\x13"), /stale/);
	view.snapshot = await store.load();
	view.inbox = schedule(view.snapshot, errors).inbox;
	await press("\x1b", "y", "a", "\x1b[200~q\x1b[201~", "\x13");
	const last = (await store.load()).items.get(child.id)?.item.bakery?.threads?.[0].messages.at(-1);
	assert.equal(last?.author, "human");
	assert.equal(last?.text, "q");
	assert.match(await press("\t"), /test-model · cost n\/a/);
	activity(run, { type: "session_cost", cost: 0 });
	assert.match(frame(), /test-model · \$0\.000/);
	activity(run, { type: "session_cost", cost: 1.234 });
	assert.match(frame(), /test-model · \$1\.234/);
	start("a", "read");
	start("b", "read");
	end("b", "read", "second");
	end("a", "read", "first");
	start("c", "bash");
	assert.match(frame(), /→ bash/);
	end("c", "bash", "✓ test\nfailed", true);
	activity(run, { assistantMessageEvent: { type: "text_delta", delta: "Next step" } });
	for (const width of [24, 100]) {
		const transcript = frame(width);
		assert.match(transcript, /✓ read\n  .*"a".*\n  │ first\n\n✓ read\n  .*"b".*\n  │ second/);
		assert.match(transcript, /✗ Error bash\n  .*\n  │ ✓ test\n  │ failed\n\nNext step/);
	}
	start("d", "bash");
	end("d", "bash", "界".repeat(80) + "\n" + "line\n".repeat(15) + "\x1b]52;c;secret\x07result");
	assert.match(frame(15), /│ .*result/);
	const history = (text: string) => text.split("\n").slice(3, -1);
	const bottom = history(frame());
	const previous = history(await press("\x15"));
	assert.deepEqual(previous.slice(10), bottom.slice(0, 10));
	assert.deepEqual(history(await press("?", "\x04", "\x1b")), previous);
	const top = history(await press("\x15", "\x15"));
	assert(top.includes("  │ first"));
	assert.deepEqual(history(await press("\x15")), top);
	assert.deepEqual(history(await press("\x04")).slice(0, 10), top.slice(10));
	assert.deepEqual(history(await press("\x04", "\x04", "\x04")), bottom);
	assert.deepEqual(history(await press("\x15")), previous);
	activity(run, { assistantMessageEvent: { type: "text_delta", delta: "live" } });
	assert.deepEqual(history(frame()), previous);
	const job = (id: string) => ({ job: { id, command: "compile", startedAt: Date.now(), status: "running" as const } });
	activity(run, { type: "background_tasks", tasks: [job("b1")] });
	assert.deepEqual(history(frame()).slice(0, -3), previous.slice(0, -3));
	assert.match(frame(), /─ Background tasks .*\n◐ bash b1 — compile\n  .*\nTab views/);
	activity(run, { type: "background_tasks", tasks: Array.from({ length: 8 }, (_, i) => job(`j${i}`)) });
	assert.match(frame(), /bash j4 .*\n3 hidden\nTab views/);
	assert.doesNotMatch(frame(), /bash b1|\/jobs/);
	view.active.pop();
	run.suspended = true;
	view.recent = endSession(view.recent, run, run.started + 5000);
	assert.equal(run.backgroundTasks, undefined);
	const other: Run = { id: "cccccc", session: "second", started: Date.now(), tokens: 0, activity: [], backgroundTasks: [job("other")] };
	view.snapshot.items.set(other.id, { item: { ...root, id: other.id, repos: [join(dir, "界-api")] }, revision: "" });
	view.active.push(other);
	other.model = "界";
	other.ended = other.started + 3599000;
	const columns = (line: string) => Array.from(line.matchAll(/ · /g), match => visibleWidth(line.slice(0, match.index)));
	const [, running, suspended] = frame(120).split("\n");
	assert.match(suspended, /› #aaaaaa .*0:05 · suspended +· bakery-ui-\S+ · test-model · \$1\.234/);
	assert.match(running, /59:59 · running +· 界-api +· 界/);
	assert.equal(columns(running).length, 5);
	assert.deepEqual(columns(running), columns(suspended));
	other.ended += 1000;
	other.outcome = "interrupted";
	const interrupted = frame(120).split("\n")[1];
	assert.match(interrupted, / 1:00:00 · interrupted · 界-api/);
	assert.deepEqual(columns(interrupted), columns(running));
	delete other.ended;
	delete other.outcome;
	await press("k");
	run = { id: root.id, started: run.started + 60000, tokens: 0, activity: [] };
	startSession(view.recent, run, "first");
	view.active.unshift(run);
	activity(run, { type: "message_end", message: { role: "assistant", model: "test-model", usage: { totalTokens: 8 } } });
	activity(run, { type: "session_cost", cost: 1.5 });
	assert.match(frame(), /› #cccccc/);
	assert.match(frame(), /bash other/);
	assert.deepEqual((await press("k")).split("\n").slice(4, -1), previous.slice(0, -1));
	view.active.pop();
	const resumed = await press("\x04", "\x04");
	assert.match(resumed, /live.*\n\n.*Z · Suspended\n\n.*Z · Resumed/s);
	assert.match(resumed, /running · test-model · \$1\.500/);
	assert.equal(run.tokens, 50);
	activity(run, { assistantMessageEvent: { type: "text_delta", delta: " update\n".repeat(24) + "latest" } });
	assert.match(frame(), /latest/);
	for (let i = run.activity.length; i < 200; i++) start(String(i), "read");
	assert.doesNotMatch(frame(), /discarded/);
	const anchored = history(await press("\x15", "\x15"));
	const path = "a".repeat(501);
	start(path, "read");
	end(path, "read", "b".repeat(501));
	assert.deepEqual(history(frame()), anchored);
	await press("\x04", "\x04", "\x04");
	const truncated = frame(600);
	assert.match(truncated, /1 older entry discarded/);
	assert.match(truncated, /\{"path":"a{491}… \[truncated\]\n  │ b{500}… \[truncated\]/);
	assert.match(await press("q", "P", "\r"), /interrupts work.*Cancel and press P.*\nQuit and stop/);
	assert.equal(view.globalPaused, false);
	assert.match(await press("n", "P", "q"), /Pause all\?  y yes · n\/Esc cancel/);
	assert.equal(view.globalPaused, false);
	view.globalPaused = true;
	assert.match(await press("y", "q"), /interrupts wind-down/);
	assert.match(await press("\x1b", "\t"), /Pausing · 1 worker remaining/);
	assert.match(await press("\t"), /Pausing · 1 worker remaining/);
	assert.match(await press("P", "n", "P"), /Resume all\?/);
	assert.equal(view.globalPaused, true);
	assert.doesNotMatch(await press("y", "\t", "\t"), /worker remaining/);
	assert.deepEqual(actions, []);
	assert.match(await press("r"), /Cannot retry #aaaaaa: no pending error/);
	assert.match(await press("x", "r", "\t"), /Interrupt #aaaaaa\?  y yes · n\/Esc cancel/);
	await press("n", "y", "x", "\x1b", "y", "x");
	assert.deepEqual(actions, []);
	view.active = [other, { ...run, started: run.started + 1 }];
	assert.match(frame(), /#cccccc · .*running.*\n.*› #aaaaaa · .*running/);
	assert.match(await press("y"), /Cannot interrupt #aaaaaa: selected run is not active/);
	await press("j", "x", "y");
	assert.deepEqual(actions, ["interrupt aaaaaa"]);
	view.recent.push({ ...view.active.pop()!, outcome: "interrupted", ended: Date.now() });
	errors.set(root.id, "interrupted");
	frame();
	assert.match(await press("x"), /Cannot interrupt #aaaaaa: selected run is not active/);
	assert.match(await press("r"), /Retry #aaaaaa\?  y yes · n\/Esc cancel/);
	await press("\x1b", "y", "r", "n", "y", "r");
	assert.deepEqual(actions, ["interrupt aaaaaa"]);
	view.recent.unshift({ ...view.recent[0], session: "third", started: run.started + 2 });
	frame();
	assert.match(await press("y"), /Cannot retry #aaaaaa: selected run is not the latest/);
	await press("k", "r");
	errors.clear();
	assert.match(await press("y"), /Cannot retry #aaaaaa: no pending error/);
	errors.set(root.id, "interrupted");
	frame();
	await press("r", "y");
	assert.deepEqual(actions, ["interrupt aaaaaa", "retry aaaaaa"]);
	view.active = [];
	view.recent = [];
	errors.clear();
	frame();
	assert.match(await press("x"), /Cannot interrupt: no worker selected/);
	assert.match(await press("r"), /Cannot retry: no worker selected/);
	errors.set(child.id, "failed");
	frame();
	await press("r", "y");
	view.survivors.set(root.id, dir);
	assert.match(await press("P", "y"), /Pausing · 1 worker remaining/);
	view.survivors.clear();
	assert.match(frame(), /Paused · safe to quit/);
	assert.doesNotMatch(await press("q"), /interrupts/);
	await press("y");
	assert.deepEqual(actions, ["interrupt aaaaaa", "retry aaaaaa", "retry bbbbbb", "quit"]);
} finally {
	await rm(dir, { recursive: true, force: true });
}
