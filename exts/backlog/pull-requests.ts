import { autonomous } from "./pr-policy.ts";
import type { Supervision } from "./pr-state.ts";
import type { BacklogItem, StoreSnapshot } from "./store.ts";
import type { BakeryData, PullRequest } from "./threads.ts";

export function pullRequestUrl(value: string): string {
	const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)\/?$/i.exec(value)
		?? /^([^/]+\/[^/]+)#([1-9]\d*)$/.exec(value);
	if (!match || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/(?!\.{1,2}$)[a-z0-9_.-]+$/i.test(match[1]) || !Number.isSafeInteger(Number(match[2]))) {
		throw new Error("Expected GitHub PR URL or owner/repo#number");
	}
	return `https://github.com/${match[1].toLowerCase()}/pull/${match[2]}`;
}

function canonical(refs: PullRequest[]): PullRequest[] {
	const seen = new Set<string>();
	return refs.map(({ repository, number, url }) => {
		const expected = pullRequestUrl(`${repository}#${number}`);
		if (!Number.isSafeInteger(number) || typeof url !== "string" || expected !== url.toLowerCase().replace(/\/$/, "")) {
			throw new Error(`Invalid GitHub PR reference: ${repository}#${number}`);
		}
		if (seen.has(expected)) throw new Error(`Duplicate GitHub PR: ${expected}`);
		seen.add(expected);
		return { repository: repository.toLowerCase(), number, url: expected };
	});
}

type Binding = NonNullable<Supervision["binding"]>;
type Publication = PullRequest & Partial<Pick<Binding, "target" | "prerequisite">>;

export function validateBranch(name: string) {
	if (!name || /[\s~^:?*\[\\\x00-\x1f\x7f]|\.\.|@\{|\.$/.test(name) || name.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock"))) {
		throw new Error("Expected the intended destination branch");
	}
}

function validateBinding(url: string, { target, prerequisite }: Binding) {
	validateBranch(target);
	if (!prerequisite) return;
	validateBranch(prerequisite.destination);
	const lower = pullRequestUrl(prerequisite.url);
	if (lower !== prerequisite.url || lower === url || !lower.startsWith(url.slice(0, url.lastIndexOf("/") + 1))) {
		throw new Error("Expected another PR in the same repository");
	}
}

export function validatePullRequests(data: BakeryData) {
	if (data.pullRequests) data.pullRequests = canonical(data.pullRequests);
	const owned = new Set(data.pullRequests?.map(ref => ref.url));
	const supervised = new Set<string>();
	for (const { url, binding } of data.supervision ?? []) {
		if (!owned.has(url) || supervised.has(url)) throw new Error(`Invalid supervised PR: ${url}`);
		if (binding) validateBinding(url, binding);
		supervised.add(url);
	}
	for (const record of [...data.checkpoints ?? [], ...data.deliveries ?? []]) {
		if (!record.pullRequests) continue;
		record.pullRequests = canonical(record.pullRequests);
		if (record.pullRequests.some(ref => !owned.has(ref.url))) throw new Error("Unowned GitHub PR in publication evidence");
	}
}

function initialBinding(item: BacklogItem, snapshot: StoreSnapshot, batch: Set<string>, url: string, ref: Publication, finish: boolean): Supervision {
	if (!ref.target) throw new Error(`First autonomous publication requires an intended target: ${url}`);
	const binding: Binding = { target: ref.target };
	if (ref.prerequisite) binding.prerequisite = { url: pullRequestUrl(ref.prerequisite.url), destination: ref.prerequisite.destination };
	validateBinding(url, binding);
	const prerequisite = binding.prerequisite;
	if (!prerequisite) return { url, binding };
	const local = batch.has(prerequisite.url) || item.bakery?.pullRequests?.some(pr => pr.url === prerequisite.url);
	const owner = local ? item : [...snapshot.items.values()].find(({ item }) =>
		item.bakery?.pullRequests?.some(pr => pr.url === prerequisite.url))?.item;
	if (!owner || snapshot.blocked?.has(owner.id) || owner.assignedTo !== "bakery" || owner.status === "dropped") {
		throw new Error("Expected an available recorded stack prerequisite");
	}
	const lower = owner.bakery?.supervision?.find(pr => pr.url === prerequisite.url);
	if (owner.status === "done" || (finish && owner.id === item.id) || lower?.verified || lower?.observed?.state === "MERGED") {
		throw new Error("Cannot bind an already merged prerequisite");
	}
	return { url, binding, prerequisite: { ...prerequisite } };
}

export function recordPullRequests(item: BacklogItem, snapshot: StoreSnapshot, refs: Publication[], finish = false): PullRequest[] {
	if (!refs.length) throw new Error("PR delivery requires verified pullRequests");
	const publication = canonical(refs);
	const urls = new Set(publication.map(ref => ref.url));
	for (const { item: other } of snapshot.items.values()) {
		if (other.id === item.id) continue;
		for (const ref of other.bakery?.pullRequests ?? []) {
			if (urls.has(ref.url)) throw new Error(`${ref.url} already owned by ${other.id}`);
		}
	}
	const owned = new Set(item.bakery?.pullRequests?.map(ref => ref.url));
	const additions: Supervision[] = [];
	if (autonomous(item)) {
		for (const [index, { url }] of publication.entries()) {
			const ref = refs[index];
			if (!owned.has(url)) {
				additions.push(initialBinding(item, snapshot, urls, url, ref, finish));
				continue;
			}
			const binding = item.bakery?.supervision?.find(pr => pr.url === url)?.binding;
			if ((ref.target !== undefined && ref.target !== binding?.target) || (ref.prerequisite &&
				(pullRequestUrl(ref.prerequisite.url) !== binding?.prerequisite?.url || ref.prerequisite.destination !== binding?.prerequisite?.destination))) {
				throw new Error(`Cannot change an autonomous binding through republication: ${url}`);
			}
		}
	}
	const data = item.bakery ??= {};
	if (additions.length) (data.supervision ??= []).push(...additions);
	(data.pullRequests ??= []).push(...publication.filter(ref => !owned.has(ref.url)));
	return publication;
}
