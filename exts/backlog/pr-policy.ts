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

export function pendingPolicy(item: BacklogItem, repo?: ReturnType<typeof repositoryPolicy>): Policy {
	if (item.supervision) return { mode: item.supervision, source: "override" };
	const mode = (repo ?? repositoryPolicy(item.repos[0])).supervision;
	return mode ? { mode, source: "repository" } : { mode: "supervised", source: "default" };
}

export function autonomous(item: BacklogItem): boolean {
	const policy = item.bakery?.policy;
	return policy?.mode === "autonomous" && (policy.source === "override" ? item.supervision === "autonomous" :
		policy.source === "repository" && item.supervision === undefined);
}

export function describePolicy(item: BacklogItem): string {
	let repo;
	try {
		repo = repositoryPolicy(item.repos[0]);
	} catch {
		// Frozen policies and explicit overrides remain readable without repository config.
	}
	if (repo?.delivery === "local") return "";
	const label = `PR supervision (roots only; override: ${item.supervision ?? "none"})`;
	const frozen = item.bakery?.policy;
	if (frozen) return `${label}: ${frozen.mode} (frozen, ${frozen.source})`;
	if (provisioned(item)) return `${label}: supervised (legacy, frozen)`;
	if (!repo && !item.supervision) return `${label}: pending (repository policy unavailable)`;
	const { mode, source } = pendingPolicy(item, repo);
	return `${label}: ${mode} (pending, ${source})`;
}
