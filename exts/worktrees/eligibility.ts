import { repoLabel } from "../backlog/repo.ts";
import type { BacklogItem } from "../backlog/store.ts";
import { checkout } from "../bakery/local.ts";
import type { Worktree } from "./git.ts";

export function releaseEligibility(root: string, tree: Worktree, item?: BacklogItem): "ready" | "early" | "blocked" {
	if (!item || tree.managed?.name !== `#${item.id}` || !item.repos.includes(repoLabel(root, root))) return "blocked";
	const finished = item.status === "done" || item.status === "dropped";
	const data = item.bakery;
	if (data?.pausedAt || data?.wait || data?.landing) return "blocked";
	if (data?.branch || data?.sessions?.length) {
		// Delivery can precede worker shutdown. Don't race cleanup or release an interrupted run.
		const delivery = data.deliveries?.at(-1);
		if (!delivery?.cleanup || (delivery.commit ?? data.base) !== tree.head) return "blocked";
		if (data.branch !== tree.branch) {
			// A release can stop after detaching but before unlinking the claim.
			if (!tree.pool || tree.branch || data.branch !== `bakery-${item.id}`) return "blocked";
			try {
				if (checkout(root)("rev-parse", "--verify", `refs/heads/${data.branch}`) !== tree.head) return "blocked";
			} catch { return "blocked"; }
		}
	}
	if (finished) return "ready";
	return item.assignedTo === "bakery" || data ? "blocked" : "early";
}
