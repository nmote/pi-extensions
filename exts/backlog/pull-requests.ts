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

export function validatePullRequests(data: BakeryData) {
	if (data.pullRequests) data.pullRequests = canonical(data.pullRequests);
	const owned = new Set(data.pullRequests?.map(ref => ref.url));
	const supervised = new Set<string>();
	for (const { url } of data.supervision ?? []) {
		if (!owned.has(url) || supervised.has(url)) throw new Error(`Invalid supervised PR: ${url}`);
		supervised.add(url);
	}
	for (const record of [...data.checkpoints ?? [], ...data.deliveries ?? []]) {
		if (!record.pullRequests) continue;
		record.pullRequests = canonical(record.pullRequests);
		if (record.pullRequests.some(ref => !owned.has(ref.url))) throw new Error("Unowned GitHub PR in publication evidence");
	}
}

export function recordPullRequests(item: BacklogItem, snapshot: StoreSnapshot, refs: PullRequest[]): PullRequest[] {
	if (!refs.length) throw new Error("PR delivery requires verified pullRequests");
	const publication = canonical(refs);
	const urls = new Set(publication.map(ref => ref.url));
	for (const { item: other } of snapshot.items.values()) {
		if (other.id === item.id) continue;
		for (const ref of other.bakery?.pullRequests ?? []) {
			if (urls.has(ref.url)) throw new Error(`${ref.url} already owned by ${other.id}`);
		}
	}
	const owned = (item.bakery ??= {}).pullRequests ??= [];
	for (const ref of publication) if (!owned.some(existing => existing.url === ref.url)) owned.push(ref);
	return publication;
}
