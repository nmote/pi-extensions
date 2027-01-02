import { repositoryPolicy } from "../../bakery/policy.ts";
import type { BacklogItem } from "./item.ts";
import type { BakeryData } from "./threads.ts";

type Policy = NonNullable<BakeryData["policy"]>;

// Only delegation, pause and incoming messages can precede first provisioning.
export function provisioned({ id, bakery }: BacklogItem): boolean {
	if (!bakery) return false;
	const { start, pausedAt, threads, ...execution } = bakery;
	return Object.keys(execution).length > 0 || !!threads?.some(t => t.messages.some(m => m.author === id));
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
