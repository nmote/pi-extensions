import { expandHome } from "../backlog/repo.ts";
import { assertAvailable, type BacklogItem, type StoreSnapshot } from "../backlog/store.ts";
import { checkout, pin } from "./local.ts";

/** Decide under the backlog lock, before the child becomes runnable. */
export function delegationStart(item: BacklogItem, snapshot: StoreSnapshot, defer: (pinStart: () => void) => void = run => run()): string {
	if (!item.parent) return "default";
	const parent = snapshot.items.get(item.parent)?.item;
	if (!parent) throw new Error(`Missing Bakery parent ${item.parent}`);
	if (parent.assignedTo !== "bakery" || !parent.bakery?.branch || parent.repos.length !== 1 ||
		item.repos.length !== 1 || parent.repos[0] !== item.repos[0]) return "default";

	assertAvailable(snapshot, item.id, parent.id);
	const repo = expandHome(item.repos[0]);
	const git = checkout(repo);
	const branch = `bakery-${parent.id}`;
	if (parent.bakery.branch !== branch) throw new Error(`Expected parent branch ${branch}`);
	const commit = git("show-ref", "--verify", "--hash", `refs/heads/${branch}`);
	if (git("cat-file", "-t", commit) !== "commit") throw new Error(`Invalid parent commit on ${branch}`);
	defer(() => pin(repo, "starts", commit));
	return commit;
}
