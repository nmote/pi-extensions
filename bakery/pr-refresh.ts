import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { type BacklogItem, type BacklogStore, formatItem, type StoreSnapshot, timestamp } from "../exts/backlog/store.ts";
import { getPR, notifyPR, ownedPR, type Supervision } from "../exts/backlog/supervision.ts";
import type { Status } from "./github.ts";
import type { View } from "./model.ts";

function observe(pr: Supervision, status: Status) {
	const old = pr.observed;
	const { state, isDraft: draft, head, headRef, target, decision, feedback, conflict, queued, queueFailed, ciSettled: ci } = status;
	if (old && old.state === state && state !== "OPEN") return;
	if (pr.merge && old && old.target !== target && old.target !== pr.merge) {
		delete pr.merge;
		notifyPR(pr, "merge revoked (target changed while held)");
	}
	const current = { ...old, state, draft, head, headRef, target, generation: old?.generation ?? "" };
	const changes: string[] = [];
	if (!old) changes.push("first observation");
	if (old?.state !== state) changes.push(state.toLowerCase());
	if (old && old.draft !== draft) changes.push(draft ? "draft" : "ready");
	if (old && (old.head !== head || old.headRef !== headRef)) changes.push("head");
	if (old && old.target !== target) changes.push("target");
	if (old?.queued && queued === false) changes.push("queue removal");
	if (!old?.queueFailed && queueFailed) changes.push("queue failure");
	if (queued !== undefined) current.queued = queued;
	if (queueFailed !== undefined) current.queueFailed = queueFailed;
	for (const [key, value] of Object.entries({ decision, feedback, ci })) {
		if (value === undefined) continue;
		const category = key as "decision" | "feedback" | "ci";
		if (old?.[category] !== value) changes.push(category);
		current[category] = value;
	}
	if (conflict !== undefined) {
		if (old?.conflict !== conflict) changes.push("conflict");
		current.conflict = conflict;
	}
	if (isDeepStrictEqual(old, current)) return;
	current.generation = randomUUID();
	pr.observed = current;
	if (old?.target !== target || old?.feedback !== current.feedback || old?.state !== state) pr.revision = randomUUID();
	if (changes.length) notifyPR(pr, ...changes);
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

export function reconcile(pr: Supervision, merged: ReturnType<typeof mergedPRs>) {
	const edge = pr.prerequisite;
	const proof = edge && merged.get(edge.url);
	const base = proof === "conflict" ? true : proof;
	if (edge && !edge.merged && base) {
		edge.merged = true;
		notifyPR(pr, `prerequisite merged: ${edge.url}`);
	}
	const binding = bindingChange(pr, merged);
	if (binding) {
		pr.binding = binding;
		pr.revision = randomUUID();
		notifyPR(pr, binding.mismatch ? "unexpected stack destination" : `stack destination verified: ${binding.target}`);
	}
	const target = pr.observed?.target;
	if (!pr.merge || !target || pr.merge === target) return;
	// Hold the old grant, unusable but revocable, until the lower merge is verified.
	if (edge?.destination === target && (!base || base === true)) return;
	if (edge?.destination === target && base && base !== true && base.headRef === pr.merge && base.target === target) {
		pr.merge = target;
	} else {
		delete pr.merge;
		notifyPR(pr, "merge revoked (unexpected target)");
	}
	pr.revision = randomUUID();
}

/** Apply one refresh and its prerequisite notifications atomically, regardless of fetch order. */
export async function persistRefresh(store: BacklogStore, view: Pick<View, "snapshot">,
	results: { id: string; url: string; status: Status }[], signal: AbortSignal) {
	if (!results.length) return;
	await store.withLock(async locked => {
		const snapshot = await locked.load();
		signal.throwIfAborted();
		const before = new Map<BacklogItem, string>();
		function active(item: BacklogItem | undefined): item is BacklogItem {
			return item?.assignedTo === "bakery" && item.status !== "done" && item.status !== "dropped" && !snapshot.blocked?.has(item.id);
		}
		for (const { id, url, status } of results) {
			const item = snapshot.items.get(id)?.item;
			const prior = view.snapshot.items.get(id)?.item;
			if (!active(item) || !prior?.bakery?.pullRequests?.some(p => p.url === url) || !item.bakery?.pullRequests?.some(p => p.url === url)) continue;
			if (getPR(prior, url)?.observed?.generation !== getPR(item, url)?.observed?.generation) continue;
			if (!before.has(item)) before.set(item, formatItem(item));
			observe(ownedPR(item, url), status);
		}
		const merged = mergedPRs(snapshot);
		const writes = new Map<string, string>();
		for (const { item } of snapshot.items.values()) {
			if (!active(item) || !item.bakery?.supervision) continue;
			const original = before.get(item) ?? formatItem(item);
			for (const pr of item.bakery.supervision) reconcile(pr, merged);
			if (original === formatItem(item)) continue;
			item.updated = timestamp();
			writes.set(item.id, formatItem(item));
		}
		if (writes.size) await locked.commit(writes, [], signal);
	}, signal);
}
