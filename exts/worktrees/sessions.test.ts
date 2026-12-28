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
		const leaf = source.getLeafId()!;
		source.appendMessage({ role: "user", content: "Other branch", timestamp: Date.now() });
		source.branch(leaf);
		let opened!: SessionManager;
		let cancelled = false;
		const ctx = {
			sessionManager: source,
			async switchSession(file: string) { opened = SessionManager.open(file, dir); return { cancelled }; },
		} as unknown as ExtensionCommandContext;
		await startSession(ctx, { cwd: target });
		assert.equal(opened.getCwd(), target);
		assert.notEqual(opened.getSessionId(), source.getSessionId());
		assert.notEqual(opened.getSessionId(), existing.getSessionId());
		assert.equal(opened.getHeader()?.parentSession, source.getSessionFile());
		assert.deepEqual(opened.getEntries(), source.getBranch());
		assert.equal((await SessionManager.list(target, dir)).length, 2);
		const destination = { cwd: target, backlogId: "abc123" };
		await startSession(ctx, destination);
		const entry = opened.getLeafEntry();
		assert(entry?.type === "custom" && entry.customType === ASSOCIATION_ENTRY);
		assert.deepEqual(entry.data, { id: "abc123", sessionId: opened.getSessionId() });
		assert.equal(entry.parentId, leaf);
		assert.deepEqual(opened.getBranch().slice(0, -1), source.getBranch());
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
