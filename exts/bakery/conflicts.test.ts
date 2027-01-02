import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { workspace } from "../../bakery/workspace.ts";
import { injectBlocked } from "../../bakery/fixtures/blocked.ts";
import { BacklogStore, formatItem, type BacklogItem } from "../backlog/store.ts";
import { mutateTask } from "../backlog/task.ts";
import { AUTO_APPROVE_STATE_CHANNEL } from "../shared/subagent-protocol.ts";
import { writeSession } from "../worktrees/sessions.ts";
import bakery from "./index.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "bakery-conflicts-")));
const repo = join(dir, "repo");
const home = join(dir, "agent");
const id = "abc123";
const previous = { ...process.env };
const cwd = process.cwd();
try {
	delete process.env.PI_SUBAGENT_RUN_ID;
	delete process.env.PI_SUBAGENT_TOKEN;
	delete process.env.PI_SUBAGENT_PROTOCOL_VERSION;
	mkdirSync(repo);
	mkdirSync(home);
	writeFileSync(join(home, "bakery.json"), JSON.stringify({ repositories: { [repo]: { delivery: "pr" } } }));
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
	execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "base"]);
	const backlog = join(dir, "items");
	Object.assign(process.env, {
		PI_BACKLOG_DIR: backlog, PI_CODING_AGENT_DIR: home, GIT_CONFIG_GLOBAL: "/dev/null",
		BAKERY_ID: id, BAKERY_MODE: "task", BAKERY_ROOT: repo, BAKERY_DELIVERY: "branch",
	});
	delete process.env.BAKERY_RUN_DIR;
	const store = new BacklogStore(backlog);
	const item: BacklogItem = { id, title: "Task", body: "", status: "open", repos: [repo], assignedTo: "bakery", created: "1", updated: "1" };
	await store.commit(new Map([[id, formatItem(item)]]), []);
	const ws = await workspace(store, item, new AbortController().signal);
	await mutateTask(store, id, latest => {
		latest.status = "in_progress";
		latest.bakery!.sessions = [ws.session];
	});
	const sessionFile = writeSession(SessionManager.create(ws.cwd, join(home, "bakery/sessions"), { id: ws.session }));
	Object.assign(process.env, { BAKERY_SESSION: ws.session, BAKERY_SESSION_FILE: sessionFile, BAKERY_WORKTREE_TOKEN: ws.managed.token });
	process.chdir(ws.physical);
	const handlers = new Map<string, (event: any, ctx: any) => any>();
	const tools = new Map<string, any>();
	const notices: string[] = [];
	let active: string[] = [];
	const pi = {
		on(name: string, handler: (event: any, ctx: any) => any) { handlers.set(name, handler); return () => {}; },
		events: {
			on(name: string, callback: (value: any) => void) {
				if (name === "subagents:work-probe") callback(() => false);
				return () => {};
			},
			emit(name: string, data: any) {
				if (name === AUTO_APPROVE_STATE_CHANNEL) data.respond({ workerReady: true });
			},
		},
		registerTool(tool: any) { tools.set(tool.name, tool); },
		registerCommand() {},
		setActiveTools(names: string[]) { active = names; },
		getActiveTools() { return active; },
		getCommands() { return [{ name: "autonomous" }]; },
		appendEntry() {},
	} as unknown as ExtensionAPI;
	bakery(pi);
	const ctx = {
		cwd: ws.cwd, mode: "rpc", signal: undefined, sessionManager: SessionManager.open(sessionFile),
		ui: { notify(text: string) { notices.push(text); } }, hasPendingMessages: () => false,
	};
	await handlers.get("session_start")!({ reason: "startup" }, ctx);
	assert(notices.some(text => text.includes('"ready"')), notices.join("\n"));
	assert(active.includes("ask") && active.includes("message"));
	const parent = "pppppp";
	await store.commit(new Map([[parent, formatItem({ ...item, id: parent })]]), []);
	await mutateTask(store, id, task => { task.parent = parent; });
	const update = () => handlers.get("message_end")!({ message: { role: "user", content: "Supervisor changed" } }, ctx);
	await update();
	assert(!active.includes("ask"));
	await mutateTask(store, parent, task => { task.status = "dropped"; });
	await update();
	assert(active.includes("ask"));
	const question = { question: "Proceed?", context: "No tests", recommendation: "Add tests" };
	const toolCall = handlers.get("tool_call")!;
	assert.equal(await toolCall({ toolName: "bash", input: {} }, ctx), undefined);
	const blocked = new Map([[id, "synthetic conflict"]]);
	const restore = injectBlocked(blocked);
	try {
		const result = await toolCall({ toolName: "bash", input: {} }, ctx);
		assert.equal(result.block, true);
		assert.equal(result.terminate, true);
		assert.match(result.reason, /synthetic conflict/);
		await assert.rejects(tools.get("ask").execute("call", question, undefined, undefined, ctx), /synthetic conflict/);
		assert.equal((await store.load()).items.get(id)!.item.bakery?.threads, undefined);
		blocked.clear();
		assert.equal(await toolCall({ toolName: "bash", input: {} }, ctx), undefined);
		await tools.get("ask").execute("call", question, undefined, undefined, ctx);
		assert.equal((await store.load()).items.get(id)!.item.bakery?.threads?.[0].messages[0].text, "Question:\nProceed?\n\nContext:\nNo tests\n\nRecommendation:\nAdd tests");
	} finally { restore(); }
	await ws.release?.();
} finally {
	process.chdir(cwd);
	process.env = previous;
	rmSync(dir, { recursive: true, force: true });
}
