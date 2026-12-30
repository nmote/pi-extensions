import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import backlog, { parseGraphArgs } from "./index.ts";
import { BacklogStore } from "./store.ts";
import { mutateTask } from "./task.ts";
import { sendMessage } from "./threads.ts";

for (const args of ["aa0001", "  aa0001\n"]) {
	assert.deepEqual(parseGraphArgs(args), { id: "aa0001", format: "html" });
}
for (const args of ["aa0001 --html", " --html\t aa0001 ", "aa0001 --svg", " --svg\t aa0001 "]) {
	const expected = args.includes("--html") ? "html" : "svg";
	assert.deepEqual(parseGraphArgs(args), { id: "aa0001", format: expected });
}
for (const args of ["aa0001 --png", " --png\t aa0001 "]) {
	assert.deepEqual(parseGraphArgs(args), { id: "aa0001", format: "png" });
}
for (const args of ["", "--png", "invalid", "aa0001 --unknown", "aa0001 --png --png", "aa0001 --html --png", "aa0001 bb0002", "aa0001 --png extra"]) {
	assert.equal(parseGraphArgs(args), undefined, args);
}

for (const args of ["aa0001 --only --depth 2 --svg", "--depth 2 --svg --only aa0001"]) {
	assert.deepEqual(parseGraphArgs(args), { id: "aa0001", format: "svg", only: true, depth: 2 });
}
assert.deepEqual(parseGraphArgs("--only aa0001"), { id: "aa0001", format: "html", only: true });
assert.deepEqual(parseGraphArgs("aa0001 --depth 1"), { id: "aa0001", format: "html", depth: 1 });
for (const args of [
	"aa0001 --depth", "aa0001 --depth --only", "aa0001 --depth 0", "aa0001 --depth -1",
	"aa0001 --depth 1.5", "aa0001 --depth 1e2", "aa0001 --depth 2junk", "aa0001 --depth 9007199254740992",
	"aa0001 --depth 1 --depth 2", "aa0001 --only --only", "--depth 1",
]) {
	assert.equal(parseGraphArgs(args), undefined, args);
}

const temp = mkdtempSync(join(tmpdir(), "pi-backlog-footer-"));
const previous = process.env.PI_BACKLOG_DIR;
try {
	process.env.PI_CODING_AGENT_DIR = temp;
	process.env.PI_BACKLOG_DIR = join(temp, "backlog");
	const handlers = new Map<string, (event: unknown, ctx: any) => any>();
	const completions = new Map<string, (prefix: string) => Promise<{ value: string; description?: string }[] | null>>();
	let tool: any;
	const statuses: Array<{ color: string; text: string } | undefined> = [];
	const notifications: Array<{ message: string; level: string }> = [];
	const entries: unknown[] = [];
	backlog({
		events: { emit() {}, on() {} },
		appendEntry: (customType: string, data: unknown) => entries.push({ id: `entry-${entries.length}`, type: "custom", customType, data }),
		on: (name: string, handler: any) => handlers.set(name, handler),
		registerTool: (value: any) => { tool = value; },
		registerCommand: (name: string, command: any) => {
			handlers.set(name, command.handler);
			completions.set(name, command.getArgumentCompletions);
		},
	} as any);
	const ctx = {
		cwd: temp,
		hasUI: true,
		mode: "tui",
		sessionManager: { getSessionId: () => "test", getEntries: () => entries },
		ui: {
			theme: { fg: (color: string, text: string) => ({ color, text }) },
			setStatus: (_key: string, value: any) => statuses.push(value),
			notify: (message: string, level: string) => notifications.push({ message, level }),
			select: async () => undefined,
		},
	};
	const discover = handlers.get("resources_discover")!;
	assert.equal(await discover({}, { ...ctx, mode: "rpc" }), undefined);
	const { skillPaths } = await discover({}, ctx);
	const { skills } = loadSkills({ cwd: temp, agentDir: temp, skillPaths, includeDefaults: false });
	assert.deepEqual(skills.map(skill => skill.name), ["bakery"]);
	assert.ok(handlers.has("backlog-sync"));
	assert.ok(handlers.has("backlog-conflicts"));
	await handlers.get("session_start")!({}, ctx);
	assert.equal(statuses.at(-1), undefined);
	await handlers.get("backlog-sync")!("", ctx);
	assert.match(notifications.at(-1)!.message, /Backlog sync: 0 warnings, 0 conflicts/);
	await tool.execute("add", { operations: [{ action: "add", title: "Test" }] }, undefined, undefined, ctx);
	assert.deepEqual(statuses.at(-1), { color: "dim", text: "[1 · 0]" });
	const graph = completions.get("backlog-graph")!;
	const [item] = (await graph(""))!;
	assert.equal(item.description, "Test");
	const command = handlers.get("backlog")!;
	await command(item.value, ctx);
	assert.match(notifications.at(-1)!.message, /\[open\] Test/);
	assert.ok(!notifications.at(-1)!.message.includes("file:"));
	await handlers.get("session_start")!({ reason: "resume" }, ctx);
	assert.equal(statuses.at(-1)?.text, `[#${item.value}  1 · 0]`);
	await command("", ctx);
	assert.ok(notifications.at(-1)?.message.includes(`▶ ${item.value} [open] Test`));
	const pending = command(item.value, ctx);
	await command("clear", ctx);
	await pending;
	assert.equal(statuses.at(-1)?.text, "[1 · 0]");
	assert.deepEqual((await graph(`${item.value} --svg --only --`))?.map(choice => choice.value), [`${item.value} --svg --only --depth`]);
	assert.equal(await graph(`${item.value} --depth `), null);

	await command(item.value, ctx);
	entries.push({ id: "usage-1", type: "usage", kind: "test", usage: { cost: { total: 0.25 } } });
	const syncCommand = handlers.get("backlog-sync")!;
	await syncCommand("", ctx);
	const readCosts = () => new BacklogStore(process.env.PI_BACKLOG_DIR!).readCosts();
	assert.equal((await readCosts()).get(item.value), 0.25, "manual sync flushes captured usage before reconciling");
	const sync = join(process.env.PI_BACKLOG_DIR!, "sync");
	renameSync(sync, `${sync}.offline`);
	writeFileSync(sync, "unavailable");
	await syncCommand("", ctx);
	assert.match(notifications.at(-1)!.message, /Backlog sync failed/);
	rmSync(sync, { force: true });
	renameSync(`${sync}.offline`, sync);
	entries.push({ id: "usage-2", type: "usage", kind: "test", usage: { cost: { total: 0.5 } } });
	await delay(1200);
	assert.equal((await readCosts()).get(item.value), 0.75, "a manual sync error leaves cost tracking active");

	await handlers.get("session_shutdown")!({}, ctx);
	renameSync(sync, `${sync}.offline`);
	writeFileSync(sync, "unavailable");
	await handlers.get("session_start")!({ reason: "startup" }, ctx);
	assert.match(notifications.at(-1)!.message, /Backlog sync failed/);
	entries.push({ id: "usage-3", type: "usage", kind: "test", usage: { cost: { total: 0.25 } } });
	rmSync(sync, { force: true });
	renameSync(`${sync}.offline`, sync);
	await delay(1200);
	assert.equal((await readCosts()).get(item.value), 1, "failed startup capture retains usage appended before repair");
	await handlers.get("session_shutdown")!({}, ctx);
	const execute = async (...operations: object[]): Promise<string> =>
		(await tool.execute("history", { operations }, undefined, undefined, ctx)).content[0].text;
	const body = "é\n".repeat(16_666) + "OK";
	const id = (await execute({ action: "add", title: "History", assignedTo: "bakery", body })).split(" ")[1];
	const read = { action: "read", id };
	const checkpoints = { ...read, section: "checkpoints" };
	const store = new BacklogStore(process.env.PI_BACKLOG_DIR);
	const threadId = await mutateTask(store, id, (task, snapshot) => {
		const point = { at: task.created, repo: temp, branch: "work", commit: "abc", validation: "tested", integration: "landed" };
		task.bakery = {
			checkpoints: [{ ...point, recipient: "local", summary: "old".repeat(20_000) }, { ...point, recipient: "local", summary: "recent milestone" }],
			integrations: [{ child: item.value, commit: "def", into: "abc" }],
			deliveries: [{ ...point, summary: "old\n".repeat(2_100) }, { ...point, summary: "final result", cleanup: "released" }],
		};
		const chat = sendMessage(snapshot, "session:test", id, "Progress?", undefined, true);
		sendMessage(snapshot, id, "session:test", "All tests passed", chat.id);
		for (let i = 0; i < 8; i++) sendMessage(snapshot, "session:test", id, `Pending ${i} ${"x".repeat(300)}`, undefined, true);
		return chat.id;
	});
	const current = await execute(read);
	assert.ok(Buffer.byteLength(current) > 51_200 && current.endsWith(body));
	assert.match(current, /revision: \w+/);
	assert.ok(current.includes(`awaiting ${id}`) && current.includes("Pending 7"));
	assert.doesNotMatch(current, /recent milestone|final result|Progress\?|All tests passed|x{200}|Output truncated/);
	const messages = await execute({ ...read, section: "messages" });
	assert.ok(messages.includes(`threadId: ${threadId} · version: 2 · no reply owed`));
	assert.match(messages, /Pending 7.*All tests passed/s);
	assert.doesNotMatch(messages, /Progress\?|recent milestone|final result/);
	assert.match(await execute({ ...read, threadId }), /session:test message \(needsReply\): Progress\?.*message: All tests passed/s);
	await assert.rejects(execute({ ...read, id: item.value, threadId }), /no matching thread/);
	await assert.rejects(execute({ ...checkpoints, threadId }), /not both/);
	await assert.rejects(execute({ ...read, section: "body" }), /section/);
	const history = await execute(checkpoints);
	assert.match(history, /integrated .* def into abc.*recent milestone\nvalidation: tested\nintegration: landed.*Output truncated.*section/s);
	assert.ok(Buffer.byteLength(history) <= 51_200);
	assert.equal(await execute(checkpoints, read, checkpoints), `${history}\n\n${current}`);
	const deliveries = await execute({ ...read, section: "deliveries" });
	assert.match(deliveries, /final result\nvalidation: tested\nintegration: landed\ncleanup: released.*Output truncated/s);
	assert.equal(deliveries.split("\n").length, 2_000);
	rmSync(process.env.PI_BACKLOG_DIR, { recursive: true });
	writeFileSync(process.env.PI_BACKLOG_DIR, "not a directory");
	assert.equal(await graph(""), null);
	await handlers.get("agent_end")!({}, ctx);
	assert.deepEqual(statuses.at(-1), { color: "warning", text: "[backlog: unreadable]" });
	await handlers.get("backlog-graph")!("aa0001 --unknown", ctx);
	assert.deepEqual(notifications.at(-1), { message: "Usage: /backlog-graph <item ID> [--only] [--depth n] [--html|--svg|--png]", level: "error" });
} finally {
	if (previous === undefined) delete process.env.PI_BACKLOG_DIR;
	else process.env.PI_BACKLOG_DIR = previous;
	rmSync(temp, { recursive: true, force: true });
}
