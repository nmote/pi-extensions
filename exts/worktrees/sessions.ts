import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { SessionManager, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export async function startSession(ctx: ExtensionCommandContext, cwd: string): Promise<void> {
	const source = ctx.sessionManager;
	const dir = source.getSessionDir();
	// Preserve an explicit session directory, not the source checkout's default.
	const customDir = dir === SessionManager.create(source.getCwd()).getSessionDir() ? undefined : dir;
	const session = SessionManager.create(cwd, customDir);
	const path = session.getSessionFile()!;
	// ctx.newSession keeps the current cwd; switching requires a saved header.
	mkdirSync(session.getSessionDir(), { recursive: true });
	writeFileSync(path, `${JSON.stringify(session.getHeader())}\n`, { flag: "wx", mode: 0o600 });
	const { cancelled } = await ctx.switchSession(path);
	if (cancelled) unlinkSync(path);
}
