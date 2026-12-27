import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { ASSOCIATION_ENTRY } from "../backlog/association.ts";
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
		let opened!: SessionManager;
		let cancelled = false;
		const ctx = {
			sessionManager: source,
			async switchSession(file: string) { opened = SessionManager.open(file, dir); return { cancelled }; },
		} as unknown as ExtensionCommandContext;
		await startSession(ctx, { cwd: target });
		const fresh = opened;
		assert.equal(fresh.getCwd(), target);
		assert.notEqual(fresh.getSessionId(), existing.getSessionId());
		assert.equal(fresh.getHeader()?.parentSession, undefined);
		assert.deepEqual(fresh.getEntries(), []);
		assert.equal((await SessionManager.list(target, dir)).length, 2);
		const destination = { cwd: target, backlogId: "abc123" };
		await startSession(ctx, destination);
		const entry = opened.getLeafEntry();
		assert(entry?.type === "custom" && entry.customType === ASSOCIATION_ENTRY);
		assert.deepEqual(entry.data, { id: "abc123", sessionId: opened.getSessionId() });
		assert.equal(entry.parentId, null);
		cancelled = true;
		await startSession(ctx, destination);
		assert(!existsSync(opened.getSessionFile()!));
		assert(existsSync(existing.getSessionFile()!));
	}
} finally {
	if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previous;
	rmSync(root, { recursive: true, force: true });
}
