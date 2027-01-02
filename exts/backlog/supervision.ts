import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { autonomous } from "./pr-policy.ts";
import type { Supervision } from "./pr-state.ts";
import { pullRequestUrl, validateBranch } from "./pull-requests.ts";
import type { BacklogItem, BacklogStore, StoreSnapshot } from "./store.ts";
import { mutateTask } from "./task.ts";

export { feedbackSchema, type Supervision } from "./pr-state.ts";

export function getPR(item: BacklogItem, url: string) {
	return item.bakery?.supervision?.find(pr => pr.url === url);
}

export function ownedPR(item: BacklogItem, ref: string): Supervision {
	const url = pullRequestUrl(ref);
	if (item.assignedTo !== "bakery" || item.status === "done" || item.status === "dropped" ||
		!item.bakery?.pullRequests?.some(pr => pr.url === url)) throw new Error(`Not an active owned PR: ${url}`);
	const existing = getPR(item, url);
	if (existing) return existing;
	const pr = { url };
	(item.bakery.supervision ??= []).push(pr);
	return pr;
}

export function notifyPR(pr: Supervision, ...categories: string[]) {
	pr.pending = { version: randomUUID(), categories: [...new Set([...pr.pending?.categories ?? [], ...categories])] };
}

const recheck = "merge hold verification due";

export function dueHold(pr: Supervision, now: number) {
	if (!pr.verified && (!pr.observed || pr.observed.state === "OPEN") && pr.mergeHold && pr.mergeHold.nextCheck <= now) return pr.mergeHold;
}

export function notifyHold(pr: Supervision) {
	pr.mergeHold!.notified = true;
	notifyPR(pr, recheck);
}

export function retireRecheck(pr: Supervision) {
	if (pr.mergeHold) delete pr.mergeHold.notified;
	if (!pr.pending?.categories.includes(recheck)) return;
	const remaining = pr.pending.categories.filter(category => category !== recheck);
	delete pr.pending;
	if (remaining.length) notifyPR(pr, ...remaining);
}

export function holdDetails(hold: Supervision["mergeHold"]) {
	if (!hold) return [];
	return [
		`Worker merge hold (do not merge or enqueue): ${hold.reason}`,
		`Last verification attempt: ${hold.lastAttempt === undefined ? "none" : new Date(hold.lastAttempt).toISOString()}`,
		`Next check: ${new Date(hold.nextCheck).toISOString()}${hold.notified ? " (due)" : ""}`,
	];
}

export function invalidatePR(pr: Supervision) {
	delete pr.ready;
	delete pr.merge;
	pr.revision = randomUUID();
	notifyPR(pr, "signoff invalidated");
}

export function mergeHeld(pr: Supervision | undefined) {
	return !!pr?.merge && !!pr.observed && pr.merge !== pr.observed.target;
}

export function mergedPRs(snapshot: StoreSnapshot) {
	const merged = new Map<string, NonNullable<Supervision["verified"]> | "conflict">();
	for (const { item } of snapshot.items.values()) {
		if (snapshot.blocked?.has(item.id) || item.status === "dropped") continue;
		for (const pr of item.bakery?.supervision ?? []) {
			const { observed, verified } = pr;
			if (observed?.state === "MERGED") merged.set(pr.url, observed);
			else if (item.status === "done" && verified) {
				// Contradictory branch evidence proves too little to transfer signoff.
				const conflict = observed && verified !== true && (observed.headRef !== verified.headRef || observed.target !== verified.target);
				merged.set(pr.url, conflict ? "conflict" : verified);
			}
		}
	}
	return merged;
}

// Only the publication edge can transfer standing authority, never a maintenance edit.
export function bindingChange(pr: Supervision, merged: ReturnType<typeof mergedPRs>): Supervision["binding"] {
	const binding = pr.binding;
	const edge = binding?.prerequisite;
	if (!binding || !edge || edge.destination !== pr.observed?.target || binding.target === edge.destination) return;
	const proof = merged.get(edge.url);
	if (!proof || proof === true) return;
	if (proof !== "conflict" && proof.headRef === binding.target && proof.target === edge.destination) return { target: edge.destination };
	if (!binding.mismatch) return { ...binding, mismatch: true };
}

interface Permissions {
	autonomous: boolean;
	ready: boolean;
	mergeTarget: string | null;
	hold?: "unexpected" | "unverified" | "unknown";
}

/** Standing authority and user grants are distinct. Neither establishes live eligibility. */
export function permissions(item: BacklogItem, url: string): Permissions {
	if (!item.bakery?.pullRequests?.some(ref => ref.url === url)) throw new Error(`Unowned PR: ${url}`);
	const pr = getPR(item, url);
	if (!autonomous(item)) return { autonomous: false, ready: !!pr?.ready, mergeTarget: pr?.mergeHold || mergeHeld(pr) ? null : pr?.merge ?? null };
	const binding = pr?.binding;
	const current = pr?.observed?.target;
	if (!binding) return { autonomous: true, ready: false, mergeTarget: null, hold: "unknown" };
	if (current && current !== binding.target) {
		const expected = !binding.mismatch && current === binding.prerequisite?.destination;
		return { autonomous: true, ready: true, mergeTarget: null, hold: expected ? "unverified" : "unexpected" };
	}
	return { autonomous: true, ready: true, mergeTarget: pr.mergeHold ? null : binding.target };
}

export function describePRs(item: BacklogItem) {
	return (item.bakery?.pullRequests ?? []).map(({ url }) => {
		const pr = getPR(item, url) ?? { url };
		const { autonomous, ready, mergeTarget, hold } = permissions(item, url);
		const intended = pr.binding?.target ?? pr.merge;
		const merge = mergeTarget ? `authorized into ${mergeTarget}` : hold || mergeHeld(pr)
			? `held for ${intended ?? "unknown"}; current ${pr.observed?.target ?? "unknown"} (${hold ?? "pending verification"}); do not merge` : "—";
		const edge = pr.binding?.prerequisite;
		return [
			`PR: ${url}${autonomous ? " · AUTONOMOUS" : ""} · ready: ${ready ? "authorized" : "—"} · merge: ${merge}`,
			...holdDetails(pr.mergeHold),
			...autonomous ? [] : pr.feedback?.map(({ granted, ...scope }) => `Feedback ${granted ? "authorized" : "pending"}: ${JSON.stringify(scope)}`) ?? [],
			...pr.prerequisite ? [`Prerequisite: ${pr.prerequisite.url} → ${pr.prerequisite.destination}${pr.prerequisite.merged ? " (merge observed)" : ""}`] : [],
			...autonomous && edge ? [`Bound stack transfer: ${edge.url} → ${edge.destination} only after verification`] : [],
			...pr.deadline ? [`Stack CI deadline: ${new Date(pr.deadline).toISOString()}${pr.expired ? " (expired)" : ""}`] : [],
		].join("\n");
	}).join("\n");
}

// Receipts and stack timers are independent of the decision the user inspected.
function scope(pr: Supervision | undefined) {
	if (!pr) return;
	const { revision, ready, merge, feedback, prerequisite, observed } = pr;
	return { revision, ready, merge, feedback, prerequisite, binding: pr.binding, target: observed?.target, state: observed?.state, comments: observed?.feedback };
}

export function confirmPR(store: BacklogStore, id: string, url: string, displayed: Supervision | undefined,
	action: "ready" | "merge" | "grant" | "revoke" | "accept", checkFresh?: () => void) {
	return mutateTask(store, id, (item, snapshot) => {
		checkFresh?.();
		const pr = ownedPR(item, url);
		if (displayed?.url !== pr.url || !isDeepStrictEqual(scope(pr), scope(displayed))) throw new Error("PR scope changed; inspect again");
		const permission = permissions(item, pr.url);
		if (permission.autonomous || action === "accept") {
			if (action !== "accept" || !permission.hold || !pr.binding || pr.observed?.state !== "OPEN") {
				throw new Error("Not an autonomous destination hold");
			}
			// A lower owner can finish before the scheduler reconciles the upper PR.
			if (bindingChange(pr, mergedPRs(snapshot))) throw new Error("Stack proof changed; inspect again");
			validateBranch(pr.observed.target);
			pr.binding = { target: pr.observed.target };
			pr.revision = randomUUID();
			notifyPR(pr, `destination accepted: ${pr.binding.target}`);
			return;
		}
		const revoke = action === "revoke" || (action === "ready" && pr.ready) || (action === "merge" && pr.merge);
		if (!revoke && pr.observed?.state !== "OPEN") throw new Error("Refresh the open PR before granting");
		if (action === "ready") {
			if (pr.ready) delete pr.ready;
			else pr.ready = true;
		} else if (action === "merge") {
			if (pr.merge) delete pr.merge;
			else pr.merge = pr.observed!.target;
		} else {
			const batch = pr.feedback?.filter(entry => !!entry.granted === !!revoke);
			if (!batch?.length) throw new Error("Empty feedback scope");
			for (const entry of batch) {
				if (revoke) delete entry.granted;
				else entry.granted = true;
			}
		}
		pr.revision = randomUUID();
		notifyPR(pr, `${action === "grant" || action === "revoke" ? "feedback" : action} ${revoke ? "revoked" : "authorized"}`);
	});
}
