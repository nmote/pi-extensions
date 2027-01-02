import { repositoryPolicy } from "../../bakery/policy.ts";
import type { BacklogItem } from "./item.ts";
import type { BakeryData } from "./threads.ts";

type Policy = NonNullable<BakeryData["policy"]>;

// Cleanup can remove the branch and base before a task is reopened.
export function provisioned({ bakery }: BacklogItem): boolean {
	return !!(bakery?.policy || bakery?.branch || bakery?.base || bakery?.sessions?.length ||
		bakery?.deliveries?.length || bakery?.checkpoints?.length || bakery?.pullRequests?.length ||
		bakery?.handoffTo || bakery?.completions?.length || bakery?.supervision?.length);
}

export function pendingPolicy(item: BacklogItem): Policy {
	if (item.supervision) return { mode: item.supervision, source: "override" };
	const mode = repositoryPolicy(item.repos[0]).supervision;
	return mode ? { mode, source: "repository" } : { mode: "supervised", source: "default" };
}

export function autonomous(item: BacklogItem): boolean {
	const policy = item.bakery?.policy;
	return policy?.mode === "autonomous" && (policy.source === "override" ? item.supervision === "autonomous" :
		policy.source === "repository" && item.supervision === undefined);
}

export function describePolicy(item: BacklogItem): string {
	const label = `PR supervision (roots only; override: ${item.supervision ?? "none"})`;
	const frozen = item.bakery?.policy;
	if (frozen) return `${label}: ${frozen.mode} (frozen, ${frozen.source})`;
	if (provisioned(item)) return `${label}: supervised (legacy, frozen)`;
	try {
		const { mode, source } = pendingPolicy(item);
		return `${label}: ${mode} (pending, ${source})`;
	} catch {
		return `${label}: pending (repository policy unavailable)`;
	}
}
