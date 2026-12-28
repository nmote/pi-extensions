import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { expandHome } from "../backlog/repo.ts";
import type { BacklogItem, StoreSnapshot } from "../backlog/store.ts";
import { pending } from "../backlog/threads.ts";

export const deliverySchema = Type.Object({
	summary: Type.String({ description: "Delivered changes or investigation findings" }),
	validation: Type.String({ description: "Validation performed and results, or concrete supporting evidence" }),
	integration: Type.String({ description: "Integration notes or handoff" }),
	nonCode: Type.Optional(Type.String({ description: "Only for explicitly non-code assignments: quote the scope from the title or description. Never waive requested changes." })),
}, { additionalProperties: false });

function verifyGit(item: BacklogItem, cwd: string) {
	const { base, branch } = item.bakery ?? {};
	if (!branch || !base || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) throw new Error("Missing task branch or baseline commit");
	const git = (...args: string[]) => execFileSync("git", ["--no-optional-locks", ...args], {
		cwd, encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"],
	}).trim();
	const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
	if (common !== join(realpathSync(expandHome(item.repos[0])), ".git")) throw new Error("Wrong task repository");
	if (git("symbolic-ref", "-q", "HEAD") !== `refs/heads/${branch}`) throw new Error(`Expected task branch ${branch}`);
	if (git("status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none")) throw new Error("Task worktree is not clean");
	const commit = git("rev-parse", "HEAD");
	git("merge-base", "--is-ancestor", base, commit);
	const [before, after] = git("rev-parse", `${base}^{tree}`, `${commit}^{tree}`).split("\n");
	if (before === after) throw new Error("No committed changes from the task baseline");
	return { branch, commit };
}

export function finish(item: BacklogItem, snapshot: StoreSnapshot, cwd: string, input: Static<typeof deliverySchema>) {
	for (const { item: child } of snapshot.items.values()) {
		if (child.parent === item.id && child.status !== "done" && child.status !== "dropped") {
			throw new Error(`Unfinished child ${child.id}`);
		}
	}
	if (pending(snapshot).some(q => q.origin === item.id || q.recipient === item.id)) throw new Error("Outstanding questions");
	const { summary, validation, integration, nonCode } = input;
	if (!summary.trim() || !validation.trim() || !integration.trim()) throw new Error("Summary, validation evidence and integration notes required");
	if (nonCode !== undefined && (!nonCode.trim() || !`${item.title}\n${item.body}`.includes(nonCode))) {
		throw new Error("Quote the explicitly non-code scope of the assignment");
	}
	const result = nonCode === undefined ? verifyGit(item, cwd) : {};
	((item.bakery ??= {}).deliveries ??= []).push({
		summary, validation, integration, repo: item.repos[0], at: new Date().toISOString(), ...result,
	});
	item.status = "done";
}
