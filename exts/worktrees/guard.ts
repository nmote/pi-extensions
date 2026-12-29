import { readlinkSync, realpathSync, statSync, writeSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { getAgentDir, ProjectTrustStore, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { backlogDir, BacklogStore, isItemId } from "../backlog/store.ts";
import { assertStoreAvailable } from "../bakery/availability.ts";
import { markActive } from "./git.ts";

const pool = /\/\.worktrees\/pool\/[^/]+(?:\/|$)/;
const backlog = /^(.*\/\.worktrees\/backlog\/[^/]+)(\/.*)?$/;
const guidance = "Open the task from the primary checkout with /wt #ID";

function checkout(cwd: string) {
	const physical = realpathSync.native(cwd);
	const claim = backlog.exec(cwd);
	if (pool.test(cwd) || (pool.test(physical) && !claim)) throw new Error("Physical pool sessions are unsafe");
	if (claim && physical !== cwd) {
		const link = readlinkSync(claim[1]);
		const target = resolve(dirname(claim[1]), link);
		if (!/^\.\.\/pool\/[1-9]\d*$/.test(link) || physical !== target + (claim[2] ?? "")) throw new Error("Invalid worktree link");
	}
	return { root: claim?.[1] ?? cwd, physical };
}

function claimedId(root: string): string | undefined {
	const id = backlog.exec(root)?.[1].split("/").pop();
	return id && isItemId(id) ? id : undefined;
}

async function resumeCwd(path: string) {
	const file = await open(path);
	try {
		for await (const line of file.readLines()) if (line.trim()) return JSON.parse(line.trim()).cwd as string | undefined;
	} finally { await file.close(); }
}

// Pi replaces the extension runtime between shutdown and startup. Keep the
// outgoing reservation through reload, fork, new and same-worktree resume.
type Release = () => Promise<void>;
const handoff = Symbol.for("pi-extensions.worktrees.handoff");
const runtime = globalThis as typeof globalThis & { [handoff]?: Map<string, Release> };
const pending = runtime[handoff] ??= new Map<string, Release>();

export function guardSessions(pi: ExtensionAPI) {
	let release: Release | undefined;
	let pinned: { root: string; physical: string; dev: bigint; ino: bigint } | undefined;
	const store = new BacklogStore(backlogDir());
	let conflictId: string | undefined;
	pi.on("project_trust", ({ cwd }) => {
		try {
			const { physical } = checkout(cwd);
			if (!pool.test(physical)) return { trusted: "undecided" };
			// Pi persists trust by realpath. Never inherit another task's slot-specific grant.
			const entry = new ProjectTrustStore(getAgentDir()).getEntry(cwd);
			return { trusted: entry?.decision && !pool.test(entry.path) ? "yes" : "no" };
		} catch { return { trusted: "no" }; }
	});
	pi.on("session_before_switch", async (event, ctx) => {
		if (!event.targetSessionFile) return;
		let cwd;
		try {
			cwd = await resumeCwd(event.targetSessionFile);
			if (cwd) checkout(cwd);
		} catch (error) {
			if (!cwd || (!pool.test(cwd) && !backlog.test(cwd) && (error as NodeJS.ErrnoException).code === "ENOENT")) return;
			ctx.ui.notify(`${error}. ${guidance}`, "error");
			return { cancel: true };
		}
	});
	pi.on("session_start", async (event, ctx) => {
		conflictId = undefined;
		try {
			const { root, physical } = checkout(ctx.cwd);
			const header = ctx.sessionManager.getHeader();
			if (header?.cwd && header.cwd !== ctx.cwd && (pool.test(header.cwd) || backlog.test(header.cwd) || pool.test(physical))) {
				throw new Error("Session and worktree disagree");
			}
			if (event.reason === "startup" && pool.test(process.cwd()) && process.cwd() !== physical) {
				throw new Error("Started in another pool checkout");
			}
			if (root.includes("/.worktrees/")) release = await markActive(root);
			if (backlog.test(root)) {
				if (!release || realpathSync.native(ctx.cwd) !== physical) throw new Error("Invalid worktree claim");
				const { dev, ino } = statSync(root, { bigint: true });
				pinned = { root, physical, dev, ino };
				conflictId = claimedId(root);
			}
		} catch (error) {
			// Pi ignores session_start exceptions and shutdown() is a no-op in print mode.
			if (ctx.mode === "tui") process.stdin.setRawMode?.(false);
			writeSync(2, `${error}. ${guidance}\n`);
			process.exit(1);
		}
		const key = ctx.sessionManager.getSessionFile() ?? ctx.cwd;
		const previous = pending.get(key);
		pending.delete(key);
		await previous?.();
	});
	pi.on("session_shutdown", async ({ reason, targetSessionFile }, ctx) => {
		if (!release) return;
		if (reason === "quit") await release();
		else pending.set(targetSessionFile ?? ctx.sessionManager.getSessionFile() ?? ctx.cwd, release);
		release = undefined;
	});
	async function verify(cwd: string, signal?: AbortSignal) {
		if (!pinned) return;
		const { dev, ino } = statSync(pinned.root, { bigint: true });
		if (dev !== pinned.dev || ino !== pinned.ino || realpathSync.native(cwd) !== pinned.physical) throw new Error(guidance);
		if (conflictId) await assertStoreAvailable(store, conflictId, signal);
	}
	pi.on("tool_call", (_, ctx) => verify(ctx.cwd, ctx.signal));
	pi.on("user_bash", (_, ctx) => verify(ctx.cwd, ctx.signal));
}
