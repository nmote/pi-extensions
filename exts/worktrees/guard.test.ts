import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { injectBlocked } from "../../bakery/fixtures/blocked.ts";
import { repoLabel } from "../backlog/repo.ts";
import { BacklogStore, formatItem } from "../backlog/store.ts";
import { provision, repository } from "./git.ts";
import { guardSessions } from "./guard.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "worktree-guard-")));
const root = join(dir, "repo");
const id = "abc123";
const previous = { ...process.env };
const exit = process.exit;
process.exit = ((code: number) => { throw new Error(`Unexpected process exit ${code}`); }) as typeof process.exit;
try {
	const backlog = join(dir, "items");
	Object.assign(process.env, {
		PI_BACKLOG_DIR: backlog, PI_CODING_AGENT_DIR: join(dir, "agent"), GIT_CONFIG_GLOBAL: "/dev/null",
	});
	mkdirSync(root);
	execFileSync("git", ["init", "-q", "-b", "main", root]);
	execFileSync("git", ["-C", root, "-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "base"]);
	const store = new BacklogStore(backlog);
	await store.commit(new Map([[id, formatItem({ id, title: id, status: "open", repos: [repoLabel(root, root)], body: "", created: "0", updated: "0" })]]), []);
	const destination = await provision(await repository(root), `#${id}`);
	const handlers = new Map<string, (event: any, ctx: any) => any>();
	guardSessions({ on(name: string, handler: (event: any, ctx: any) => any) {
		handlers.set(name, handler);
		return () => {};
	} } as unknown as ExtensionAPI);
	const ctx = {
		cwd: destination.cwd, mode: "rpc", signal: undefined,
		sessionManager: { getHeader: () => undefined, getSessionFile: () => "session" },
		ui: { notify() {} },
	};
	await handlers.get("session_start")!({ reason: "resume" }, ctx);
	const blocked = new Map([[id, "synthetic conflict"]]);
	const restore = injectBlocked(blocked);
	try {
		await assert.rejects(handlers.get("tool_call")!({ toolName: "bash", input: {} }, ctx), /synthetic conflict/);
		await assert.rejects(handlers.get("user_bash")!({ command: "true" }, ctx), /synthetic conflict/);
		blocked.clear();
		await handlers.get("tool_call")!({ toolName: "bash", input: {} }, ctx);
	} finally { restore(); }
	await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
} finally {
	process.exit = exit;
	process.env = previous;
	rmSync(dir, { recursive: true, force: true });
}
