import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import backlog, { parseGraphArgs } from "./index.ts";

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
	const handlers = new Map<string, (event: unknown, ctx: any) => Promise<void>>();
	const completions = new Map<string, (prefix: string) => Promise<{ value: string; description?: string }[] | null>>();
	let tool: any;
	const statuses: Array<{ color: string; text: string } | undefined> = [];
	const notifications: Array<{ message: string; level: string }> = [];
	const entries: unknown[] = [];
	backlog({
		events: { emit() {}, on() {} },
		appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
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
		sessionManager: { getSessionId: () => "test", getEntries: () => entries },
		ui: {
			theme: { fg: (color: string, text: string) => ({ color, text }) },
			setStatus: (_key: string, value: any) => statuses.push(value),
			notify: (message: string, level: string) => notifications.push({ message, level }),
		},
	};
	await handlers.get("session_start")!({}, ctx);
	assert.equal(statuses.at(-1), undefined);
	await tool.execute("add", { operations: [{ action: "add", title: "Test" }] }, undefined, undefined, ctx);
	assert.deepEqual(statuses.at(-1), { color: "dim", text: "[1 · 0]" });
	const graph = completions.get("backlog-graph")!;
	const [item] = (await graph(""))!;
	assert.equal(item.description, "Test");
	const command = handlers.get("backlog")!;
	await command(item.value, ctx);
	assert.match(notifications.at(-1)!.message, /\[open\] Test/);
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
