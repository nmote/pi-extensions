import { getAgentDir, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { backlogDir } from "../backlog/store.ts";
import { remove, safety, type Repository, type Worktree } from "./git.ts";

export async function cleanup(ctx: ExtensionCommandContext, repo: Repository) {
	if (ctx.mode !== "tui") throw new Error("/wt --clean requires the terminal UI");
	const protectedPaths = [getAgentDir(), backlogDir(), ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionFile()]
		.filter((path): path is string => !!path);
	const rows = await Promise.all(repo.trees.filter(tree => tree.managed).map(async tree => ({ tree, ...await safety(repo, tree, protectedPaths) })));
	if (!rows.length) return ctx.ui.notify("No managed worktrees", "info");
	const selected = await ctx.ui.custom<Worktree[]>((tui, theme, kb, done) => {
		const checked = new Set<Worktree>();
		let cursor = 0;
		let error = "";
		return {
			invalidate() {},
			render(width) {
				const start = Math.max(0, Math.min(cursor - 5, rows.length - 10));
				return [theme.fg("accent", `Clean up worktrees (${checked.size} selected)`),
					...rows.slice(start, start + 10).map(({ tree, blocked, status }, i) => {
						const mark = blocked ? "-" : checked.has(tree) ? "x" : " ";
						const line = `[${mark}] ${tree.managed!.name}  ${blocked ?? status}`;
						return start + i === cursor ? theme.fg("accent", `→ ${line}`) : `  ${blocked ? theme.fg("dim", line) : line}`;
					}),
					...(error ? wrapTextWithAnsi(error, width).map(line => theme.fg("error", line)) : []),
					theme.fg("muted", "↑↓ or j/k navigate · space toggle · enter review · esc cancel"),
				].map(line => truncateToWidth(line, width));
			},
			handleInput(data) {
				if (kb.matches(data, "tui.select.cancel")) return done([]);
				const confirm = kb.matches(data, "tui.select.confirm");
				if (confirm && checked.size) return done([...checked]);
				error = "";
				if (kb.matches(data, "tui.select.up") || matchesKey(data, "k")) cursor = (cursor + rows.length - 1) % rows.length;
				else if (kb.matches(data, "tui.select.down") || matchesKey(data, "j")) cursor = (cursor + 1) % rows.length;
				else if (confirm || matchesKey(data, Key.space)) {
					const { tree, blocked } = rows[cursor];
					if (blocked) error = `Cannot remove ${tree.managed!.name}: ${blocked}.`;
					else if (confirm) error = "Nothing selected. Press Space to select a worktree.";
					else if (!checked.delete(tree)) checked.add(tree);
				}
				tui.requestRender();
			},
		};
	}, { blocked: { kind: "question", message: "Select worktrees to remove" } });
	if (!selected.length) return;
	const paths = selected.map(t => t.path).join("\n");
	if (!await ctx.ui.confirm("Remove these worktrees, including ignored files?", `${paths}\nBranches and Pi sessions will be kept.`)) return;
	for (const tree of selected) {
		try {
			await remove(ctx.cwd, tree, protectedPaths);
			ctx.ui.notify(`Removed ${tree.path}`, "info");
		} catch (error) { ctx.ui.notify(String(error), "error"); }
	}
}
