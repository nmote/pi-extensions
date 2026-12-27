import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { SessionManager, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { ASSOCIATION_ENTRY } from "../backlog/association.ts";

export async function startSession(ctx: ExtensionCommandContext, { cwd, backlogId }: { cwd: string; backlogId?: string }): Promise<void> {
	const source = ctx.sessionManager;
	const dir = source.getSessionDir();
	// Preserve an explicit session directory, not the source checkout's default.
	const customDir = dir === SessionManager.create(source.getCwd()).getSessionDir() ? undefined : dir;
	const session = SessionManager.create(cwd, customDir);
	const path = session.getSessionFile()!;
	if (backlogId) session.appendCustomEntry(ASSOCIATION_ENTRY, { id: backlogId, sessionId: session.getSessionId() });
	// Switching requires a file, but Pi defers persistence until the first message.
	const lines = [session.getHeader(), ...session.getEntries()].map(entry => JSON.stringify(entry));
	mkdirSync(session.getSessionDir(), { recursive: true });
	writeFileSync(path, `${lines.join("\n")}\n`, { flag: "wx", mode: 0o600 });
	const { cancelled } = await ctx.switchSession(path);
	if (cancelled) unlinkSync(path);
}
