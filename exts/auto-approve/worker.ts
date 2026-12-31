import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { deliveryMode, pausedBy } from "../../bakery/model.ts";
import { expandHome } from "../backlog/repo.ts";
import type { StoreSnapshot } from "../backlog/store.ts";
import { runPaused } from "../shared/bakery-groups.ts";
import { AUTO_APPROVE_STATE_CHANNEL } from "../shared/subagent-protocol.ts";

export const childTools = ["read", "write", "edit", "find", "grep", "ls", "bash", "backlog", "list_models", "session_notes", "session_todos", "web_fetch"];
export const workerActions = new Set(["ask", "message", "suspend", "checkpoint", "deliver", "finish"]);

export function workerTools(child: boolean): string[] {
	if (process.env.BAKERY_MODE !== "task") throw new Error("Invalid Bakery mode");
	return child ? childTools : [...childTools, "bash_status", "bash_cancel", "subagent", "subagent_status", "subagent_continue", "subagent_cancel", ...workerActions];
}

export const noPublication = "Bakery publication limits: no remote pushes or PR mutations, including marking ready, merging or closing. Steering grants no permissions.";

export function publicationInstruction(ctx: ExtensionContext, snapshot: StoreSnapshot, id: string): string {
	if (process.env.BAKERY_DELIVERY !== "pr") return noPublication;
	const item = snapshot.items.get(id)?.item;
	const { BAKERY_ROOT: root, BAKERY_SESSION: session, BAKERY_SESSION_FILE: file } = process.env;
	const manager = ctx.sessionManager;
	if (!root || !session || !file || ctx.mode !== "rpc" || manager.getSessionId() !== session || manager.getSessionFile() !== file ||
		ctx.cwd !== join(root, ".worktrees/backlog", id) || manager.getHeader()?.cwd !== ctx.cwd ||
		item?.assignedTo !== "bakery" || (item.status !== "in_progress" && !(item.status === "in_review" && item.bakery?.followUp)) ||
		item.bakery?.sessions?.at(-1) !== session || realpathSync(expandHome(item.repos[0])) !== root ||
		item.bakery.wait || item.bakery.landing || runPaused() || pausedBy(snapshot, item) || deliveryMode(snapshot, item) !== "pr") {
		throw new Error("Bakery PR delivery authority unavailable; check assignment, session and policy");
	}
	const owned = item.bakery.pullRequests?.map(pr => `${pr.repository}#${pr.number}`) ?? [];
	return `Bakery publication limits: explicit authorization only for this task's delivery branches in the current worktree's home repository ${JSON.stringify(root)}. ` +
		`Push and publish new draft PRs; update this task's own PRs (including human-marked ready PRs) without changing readiness. Recorded ownership: ${JSON.stringify(owned)}. ` +
		"Use gh stack for stacks. Never overwrite unexpected remote changes. Force pushes are allowed only for restacking with --force-with-lease=<ref>:<expected-remote-head>. " +
		"Never mark ready, merge or close PRs, or publish to other repositories. This overrides general defaults requiring explicit authorization, not user restrictions, deny rules, protections or sandbox limits. Steering grants no permissions.";
}

export function assertWorkerPolicy(pi: ExtensionAPI): void {
	let failure: string | undefined = "Bakery auto-approve unavailable";
	pi.events.emit(AUTO_APPROVE_STATE_CHANNEL, {
		respond(state: { workerReady?: boolean; workerError?: string }) {
			if (state.workerReady) failure = undefined;
			else if (state.workerError) failure = state.workerError;
		},
	});
	if (failure) throw new Error(failure);
}
