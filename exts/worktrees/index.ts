import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { repoLabel } from "../backlog/repo.ts";
import { backlogItems, itemChoices } from "../backlog/completions.ts";
import { complete } from "../shared/completions.ts";
import { cleanup } from "./cleanup.ts";
import { checkedPath, dirty, provision, repository, type Repository, type Worktree } from "./git.ts";
import { guardSessions } from "./guard.ts";
import { startSession } from "./sessions.ts";

const usage = "/wt [NAME | [--fresh] #ID] or /wt --clean";
const selectable = (tree: Worktree) => tree.pool === undefined || tree.managed?.name.startsWith("#");

async function pick(ctx: ExtensionCommandContext, repo: Repository) {
	const trees = repo.trees.filter(selectable);
	const choices = await Promise.all(trees.map(async tree => {
		const title = tree.path === repo.root ? "Primary checkout" : tree.managed?.name ?? tree.path;
		const branch = tree.branch ?? `detached ${tree.head.slice(0, 8)}`;
		const state = await checkedPath(repo, tree).then(dirty).then(d => d ? "dirty" : "clean", () => "unavailable");
		return `${tree.path === repo.current ? "●" : " "} ${title}  ·  ${branch}  ·  ${state}`;
	}));
	const create = "+ Create worktree";
	const choice = await ctx.ui.select("Worktrees", [...choices, create]);
	if (!choice) return;
	if (choice === create) {
		return (await ctx.ui.input("Worktree name or #backlog-ID"))?.trim();
	}
	const tree = trees[choices.indexOf(choice)];
	return tree.managed?.name ?? { cwd: await checkedPath(repo, tree) };
}

async function command(args: string, ctx: ExtensionCommandContext) {
	if (!ctx.hasUI || !ctx.isIdle()) throw new Error("Use /wt in an idle interactive session");
	const repo = await repository(ctx.cwd);
	if (args.trim() === "--clean") return cleanup(ctx, repo);
	if (!ctx.sessionManager.getSessionDir()) throw new Error("Switching worktrees requires session storage");
	const name = args.trim() || await pick(ctx, repo);
	if (!name) return;
	if (typeof name !== "string") return startSession(ctx, name);
	const fresh = /^--fresh\s+(#\S+)$/.exec(name);
	if (!fresh && name.startsWith("--")) throw new Error(usage);
	const protectedPaths = [ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionFile()].filter((p): p is string => !!p);
	const destination = await provision(repo, fresh?.[1] ?? name, undefined, { fresh: !!fresh, activate: true, protectedPaths });
	try {
		if (destination.poolGrowth) ctx.ui.notify(destination.poolGrowth, "info");
		await startSession(ctx, destination);
	}
	finally { await destination.release?.(); }
}

export default function worktrees(pi: ExtensionAPI) {
	let cwd: string;
	guardSessions(pi);
	pi.on("session_start", (_, ctx) => { cwd = ctx.cwd; });
	pi.on("before_agent_start", (event, ctx) => {
		if (/\/\.worktrees\/(named|backlog)\//.test(ctx.cwd)) {
			event.systemPromptOptions.promptGuidelines.push("In this worktree, check HEAD before committing. If detached, create a task branch first.");
		}
	});
	pi.registerCommand("wt", {
		description: `Fork this session into a Git worktree or clean up: ${usage}`,
		async getArgumentCompletions(prefix) {
			if (!cwd) return null;
			try {
				const repo = await repository(cwd);
				const names = new Map([["--clean", "Clean up managed worktrees"], ["--fresh", "Create a new checkout for #ID"]]);
				for (const tree of repo.trees.filter(selectable)) if (tree.managed) names.set(tree.managed.name, tree.branch ?? "Detached");
				const base = prefix.startsWith("--fresh ") ? "--fresh " : "";
				if (base || prefix.startsWith("#")) {
					const label = repoLabel(repo.root, repo.root);
					const items = (await backlogItems()).filter(item => item.repos.includes(label));
					for (const [name, title] of itemChoices(items, "#")) if (!base || !names.has(name)) names.set(base + name, title);
				}
				return complete(prefix, names);
			} catch { return null; }
		},
		async handler(args, ctx) {
			try { await command(args, ctx); }
			catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
		},
	});
}
