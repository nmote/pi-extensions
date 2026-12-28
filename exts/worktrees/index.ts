import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { repoLabel } from "../backlog/repo.ts";
import { backlogItems, itemChoices } from "../backlog/completions.ts";
import { complete } from "../shared/completions.ts";
import { cleanup } from "./cleanup.ts";
import { checkedPath, dirty, markActive, provision, repository, type Repository } from "./git.ts";
import { startSession } from "./sessions.ts";

const usage = "/wt [NAME | #ID] or /wt --clean";

async function pick(ctx: ExtensionCommandContext, repo: Repository) {
	const choices = await Promise.all(repo.trees.map(async tree => {
		const title = tree.path === repo.root ? "Primary checkout" : tree.managed?.name ?? tree.path;
		const branch = tree.branch ?? `detached ${tree.head.slice(0, 8)}`;
		const state = await checkedPath(repo, tree).then(dirty).then(d => d ? "dirty" : "clean", () => "unavailable");
		return `${tree.path === repo.current ? "●" : " "} ${title}  ·  ${branch}  ·  ${state}`;
	}));
	const create = "+ Create worktree";
	const choice = await ctx.ui.select("Worktrees", [...choices, create]);
	if (!choice) return;
	if (choice === create) {
		const name = (await ctx.ui.input("Worktree name or #backlog-ID"))?.trim();
		if (name) return provision(repo, name);
		return;
	}
	const tree = repo.trees[choices.indexOf(choice)];
	if (tree.managed) return provision(repo, tree.managed.name);
	return { cwd: await checkedPath(repo, tree) };
}

async function command(args: string, ctx: ExtensionCommandContext) {
	if (!ctx.hasUI || !ctx.isIdle()) throw new Error("Use /wt in an idle interactive session");
	const repo = await repository(ctx.cwd);
	if (args.trim() === "--clean") return cleanup(ctx, repo);
	if (!ctx.sessionManager.getSessionDir()) throw new Error("Switching worktrees requires session storage");
	const name = args.trim();
	const destination = name ? await provision(repo, name) : await pick(ctx, repo);
	if (destination) await startSession(ctx, destination);
}

export default function worktrees(pi: ExtensionAPI) {
	let cwd: string;
	let release: (() => Promise<void>) | undefined;
	pi.on("session_start", async (_, ctx) => {
		cwd = ctx.cwd;
		if (cwd.includes("/.worktrees/")) release = await markActive(cwd);
	});
	pi.on("session_shutdown", async () => { await release?.(); });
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
				const names = new Map([["--clean", "Remove managed worktrees"]]);
				for (const tree of repo.trees) if (tree.managed) names.set(tree.managed.name, tree.branch ?? "Detached");
				if (prefix.startsWith("#")) {
					const label = repoLabel(repo.root, repo.root);
					const items = (await backlogItems()).filter(item => item.repos.includes(label));
					for (const [name, title] of itemChoices(items, "#")) names.set(name, title);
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
