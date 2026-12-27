import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { startSession } from "./sessions.ts";

const root = mkdtempSync(join(tmpdir(), "worktree-sessions-"));
const previous = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = root;
try {
	const target = join(root, "target");
	for (const dir of [undefined, join(root, "shared")]) {
		const source = SessionManager.create(join(root, "repo"), dir);
		const existing = SessionManager.create(target, dir);
		for (const session of [source, existing]) session.appendMessage({ role: "user", content: "Prior conversation", timestamp: Date.now() });
		let path = "";
		let cancelled = false;
		const ctx = {
			sessionManager: source,
			async switchSession(file: string) { path = file; return { cancelled }; },
		} as unknown as ExtensionCommandContext;
		await startSession(ctx, target);
		const fresh = SessionManager.open(path, dir);
		assert.equal(fresh.getCwd(), target);
		assert.notEqual(fresh.getSessionId(), existing.getSessionId());
		assert.equal(fresh.getHeader()?.parentSession, undefined);
		assert.deepEqual(fresh.getEntries(), []);
		assert.equal((await SessionManager.list(target, dir)).length, 2);
		cancelled = true;
		await startSession(ctx, target);
		assert(!existsSync(path));
		assert(existsSync(existing.getSessionFile()!));
	}
} finally {
	if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previous;
	rmSync(root, { recursive: true, force: true });
}
