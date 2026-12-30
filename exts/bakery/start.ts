import { expandHome } from "../backlog/repo.ts";
import { assertAvailable, type BacklogItem, type StoreSnapshot } from "../backlog/store.ts";
import { handoffParent } from "../backlog/threads.ts";
import { checkout, pin } from "./local.ts";

function assignedParent(snapshot: StoreSnapshot, item: BacklogItem) {
	const id = handoffParent(snapshot, item);
	if (!id) return;
	assertAvailable(snapshot, id);
	const parent = snapshot.items.get(id)?.item;
	if (!parent) throw new Error(`Missing Bakery parent ${id}`);
	if (parent.assignedTo === "bakery") return parent;
}

/** A terminal parent cannot handle decisions. This does not confer local landing authority. */
export function supervisor(snapshot: StoreSnapshot, item: BacklogItem) {
	const parent = assignedParent(snapshot, item);
	if (parent?.status === "open" || parent?.status === "in_progress" || parent?.status === "in_review") return parent;
}

export function branchParent(snapshot: StoreSnapshot, item: BacklogItem) {
	const parent = assignedParent(snapshot, item);
	if (parent?.repos[0] === item.repos[0]) return parent;
}

/** Decide under the backlog lock, before the child becomes runnable. */
export function delegationStart(item: BacklogItem, snapshot: StoreSnapshot, defer: (pinStart: () => void) => void = run => run()): string {
	const parent = branchParent(snapshot, item);
	if (!parent?.bakery?.branch) return "default";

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
