import { getAgentDir, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { assertAvailable, BacklogStore, backlogDir, type StoreSnapshot } from "../backlog/store.ts";
import { withRepoLock } from "../bakery/local.ts";
import { releaseEligibility } from "./eligibility.ts";
import { releaseLocked, removeLocked, safety, type Repository, type Worktree } from "./git.ts";

function eligibility(repo: Repository, tree: Worktree, snapshot: StoreSnapshot) {
	const name = tree.managed!.name;
	if (!name.startsWith("#")) return "ready";
	const id = name.slice(1);
	const item = snapshot.items.get(id)?.item;
	if (tree.pool === undefined && !item && !snapshot.errors.has(id)) return "ready";
	return releaseEligibility(repo.root, tree, item);
}

function releasing(tree: Worktree) {
	return tree.pool !== undefined && tree.managed!.name.startsWith("#");
}

export async function cleanup(ctx: ExtensionCommandContext, repo: Repository) {
	if (ctx.mode !== "tui") throw new Error("/wt --clean requires the terminal UI");
	const protectedPaths = [getAgentDir(), backlogDir(), ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionFile()]
		.filter((path): path is string => !!path);
	const store = new BacklogStore(backlogDir());
	const snapshot = await store.load();
	const rows = await Promise.all(repo.trees.filter(tree => tree.managed).map(async tree => {
		const state = eligibility(repo, tree, snapshot);
		const { blocked, status } = await safety(repo, tree, protectedPaths);
		const name = tree.managed!.name;
		const conflict = name.startsWith("#") ? snapshot.blocked?.get(name.slice(1)) : undefined;
		return { tree, blocked: conflict ?? blocked ?? (state === "blocked" ? "Bakery or unavailable task" : undefined), status, state };
	}));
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
					...rows.slice(start, start + 10).map(({ tree, blocked, status, state }, i) => {
						const mark = blocked ? "-" : checked.has(tree) ? "x" : " ";
						const action = releasing(tree) ? "release" : "remove";
						const line = `[${mark}] ${tree.managed!.name}  ${blocked ?? `${action}${state === "early" ? " (unfinished)" : ""} · ${status}`}`;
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
					if (blocked) error = `Cannot clean up ${tree.managed!.name}: ${blocked}.`;
					else if (confirm) error = "Nothing selected. Press Space to select a worktree.";
					else if (!checked.delete(tree)) checked.add(tree);
				}
				tui.requestRender();
			},
		};
	}, { blocked: { kind: "question", message: "Select worktrees to release or remove" } });
	if (!selected.length) return;
	const early = rows.filter(row => row.state === "early" && selected.includes(row.tree)).map(row => row.tree);
	const releases = selected.filter(releasing);
	const removals = selected.filter(tree => !releasing(tree));
	const names = (trees: Worktree[]) => trees.map(t => t.managed!.name).join(", ");
	if (early.length && !await ctx.ui.confirm("Clean up unfinished tasks early?", `${names(early)}\nTheir checkout paths will disappear.`)) return;
	if (releases.length && !await ctx.ui.confirm("Release these worktrees for reuse?", `${names(releases)}\nBranches, Pi sessions and ignored files will be kept.`)) return;
	if (removals.length && !await ctx.ui.confirm("Remove these worktrees, including ignored files?", `${removals.map(t => t.path).join("\n")}\nBranches and Pi sessions will be kept.`)) return;
	for (const tree of selected) {
		try {
			const action = releasing(tree) ? releaseLocked : removeLocked;
			await withRepoLock(repo.root, async () => {
				const name = tree.managed!.name;
				if (!name.startsWith("#")) return action(ctx.cwd, tree, protectedPaths);
				await store.withLock(async locked => {
					const snapshot = await locked.load(new Set([name.slice(1)]));
					assertAvailable(snapshot, name.slice(1));
					const state = eligibility(repo, tree, snapshot);
					if (state === "blocked" || (state === "early" && !early.includes(tree))) throw new Error(`Task changed: ${name}`);
					await action(ctx.cwd, tree, protectedPaths);
				});
			});
			ctx.ui.notify(releasing(tree) ? `Released ${tree.managed!.name}` : `Removed ${tree.path}`, "info");
		} catch (error) { ctx.ui.notify(String(error), "error"); }
	}
}
