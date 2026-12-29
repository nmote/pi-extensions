import { randomUUID } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { SessionManager, type ExtensionCommandContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { ASSOCIATION_ENTRY } from "../backlog/association.ts";

export function writeSession(session: SessionManager, entries: SessionEntry[] = []) {
	const path = session.getSessionFile()!;
	const lines = [session.getHeader(), ...entries].map(entry => JSON.stringify(entry));
	mkdirSync(session.getSessionDir(), { recursive: true });
	writeFileSync(path, `${lines.join("\n")}\n`, { flag: "wx", mode: 0o600 });
	return path;
}

export async function startSession(ctx: ExtensionCommandContext, { cwd, backlogId }: { cwd: string; backlogId?: string }): Promise<void> {
	const source = ctx.sessionManager;
	const dir = source.getSessionDir();
	// Preserve an explicit session directory, not the source checkout's default.
	const customDir = dir === SessionManager.create(source.getCwd()).getSessionDir() ? undefined : dir;
	const session = SessionManager.create(cwd, customDir, { parentSession: source.getSessionFile() });
	// forkFrom reads the whole file, which may end on a different branch after /tree.
	const entries = source.getBranch();
	if (backlogId) entries.push({
		type: "custom", customType: ASSOCIATION_ENTRY,
		id: randomUUID(), parentId: source.getLeafId(), timestamp: new Date().toISOString(),
		data: { id: backlogId, sessionId: session.getSessionId() },
	});
	const path = writeSession(session, entries);
	const { cancelled } = await ctx.switchSession(path);
	if (cancelled) unlinkSync(path);
}
