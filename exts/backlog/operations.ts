import { policy } from "../../bakery/policy.ts";
import { SUBAGENT_TOKEN_ENV } from "../shared/subagent-protocol.ts";
import { branchParent, delegationStart } from "../bakery/start.ts";
import { bakeryGuard, sessionOrigin } from "./protection.ts";
import { describePolicy, provisioned } from "./pr-policy.ts";
import { pullRequestUrl } from "./pull-requests.ts";
import { repoLabel } from "./repo.ts";
import { describePRs } from "./supervision.ts";
import { descriptionKey, nonCode, workerId } from "./task.ts";
import { acceptedAt, closeConversations, conversations, freshRecipients, handoffRoot, pending, respond, sendMessage } from "./threads.ts";
import {
	assertAvailable,
	BACKLOG_STATUSES,
	MAX_DEPTH,
	type BacklogItem,
	type BacklogStatus,
	type BacklogStore,
	dependencySatisfied,
	formatItem,
	isAssignee,
	isBacklogStatus,
	isItemId,
	newItemId,
	revisionOf,
	type StoredItem,
	type StoreSnapshot,
	timestamp,
} from "./store.ts";

export const MAX_BATCH_SIZE = 20;
export const MAX_TITLE_BYTES = 240;
export const MAX_BODY_BYTES = 50_000;
export const MAX_REPOS = 10;
export const MAX_DEPENDENCIES = 20;
export { MAX_DEPTH };
export const ALL_REPOS = "all";
export const ACTIVE_STATUSES: readonly BacklogStatus[] = ["open", "in_progress", "in_review"];
const TERMINAL_STATUSES: readonly BacklogStatus[] = ["done", "dropped"];

export interface BacklogOperation {
	action: unknown;
	id?: unknown;
	title?: unknown;
	body?: unknown;
	text?: unknown;
	section?: unknown;
	threadId?: unknown;
	needsReply?: unknown;
	version?: unknown;
	status?: unknown;
	assignedTo?: unknown;
	startPaused?: unknown;
	rigor?: unknown;
	supervision?: unknown;
	statuses?: unknown;
	repos?: unknown;
	repo?: unknown;
	query?: unknown;
	pr?: unknown;
	revision?: unknown;
	parent?: unknown;
	dependsOn?: unknown;
	blocked?: unknown;
}

export interface ReplyRequest {
	id: string;
	title: string;
	threadId: string;
	messageId: string;
	previousReply?: string;
}

export interface OperationContext {
	onRequest?: (request: ReplyRequest) => void;
	cwd: string;
	sessionId?: string;
	interactive?: boolean;
	origin?: string;
	scheduler?: boolean;
	beforeWrite?: (snapshot: StoreSnapshot) => void;
	now?: Date;
	home?: string;
}

const FIELDS: Record<string, readonly string[]> = {
	list: ["repo", "statuses", "pr", "query", "parent", "blocked", "assignedTo"],
	read: ["id", "section", "threadId"],
	add: ["title", "body", "repos", "status", "parent", "dependsOn", "assignedTo", "startPaused", "rigor", "supervision"],
	update: ["id", "title", "body", "status", "repos", "parent", "dependsOn", "revision", "assignedTo", "startPaused", "rigor", "supervision"],
	append: ["id", "text"],
	message: ["id", "threadId", "needsReply", "text"],
	reply: ["id", "threadId", "version", "text"],
	delete: ["id"],
};

const STATUS_ORDER: Record<BacklogStatus, number> = { in_progress: 0, open: 1, in_review: 2, done: 3, dropped: 4 };

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

function bytes(value: string): number {
	return Buffer.byteLength(value, "utf8");
}

function validateTitle(title: unknown): void {
	assert(
		typeof title === "string" && title.trim() && !/[\r\n]/.test(title) && bytes(title) <= MAX_TITLE_BYTES,
		`title must be a single non-empty line of at most ${MAX_TITLE_BYTES} bytes`,
	);
}

function validateBody(body: unknown, label: string): void {
	assert(typeof body === "string" && bytes(body) <= MAX_BODY_BYTES, `${label} must be at most ${MAX_BODY_BYTES} bytes`);
}

function validateStatus(status: unknown): void {
	assert(isBacklogStatus(status), `status must be one of ${BACKLOG_STATUSES.join(", ")}`);
}

function validateOperation(operation: BacklogOperation): void {
	assert(operation && typeof operation === "object", "operation must be an object");
	const action = operation.action;
	assert(typeof action === "string" && action in FIELDS, `unknown backlog action: ${String(action)}`);
	for (const field of Object.keys(operation)) {
		assert(field === "action" || FIELDS[action]!.includes(field), `${action} does not accept ${field}`);
	}
	if (FIELDS[action]!.includes("id")) assert(isItemId(operation.id), "id must be a backlog item ID");
	if (operation.title !== undefined || action === "add") validateTitle(operation.title);
	if (operation.body !== undefined) validateBody(operation.body, "body");
	if (operation.status !== undefined) validateStatus(operation.status);
	assert(operation.status !== "in_review", "Only Bakery deliver can set in_review");
	if (operation.supervision !== undefined) {
		assert(operation.supervision === "supervised" || operation.supervision === "autonomous" || operation.supervision === "default",
			"supervision must be supervised, autonomous or default");
	}
	if (operation.rigor !== undefined) {
		assert(operation.rigor === "standard" || operation.rigor === "thorough", "rigor must be standard or thorough");
	}
	if (operation.startPaused !== undefined) assert(operation.startPaused === true, "startPaused must be true");
	if (operation.assignedTo !== undefined) {
		assert(operation.assignedTo === "" || isAssignee(operation.assignedTo), 'assignedTo must be a trimmed single line or ""');
	}
	if (operation.repos !== undefined) {
		assert(
			Array.isArray(operation.repos) &&
				operation.repos.length > 0 &&
				operation.repos.length <= MAX_REPOS &&
				operation.repos.every((repo) => typeof repo === "string" && repo.trim()),
			`repos must list 1-${MAX_REPOS} repository paths`,
		);
	}
	if (operation.revision !== undefined) assert(typeof operation.revision === "string", "revision must be a string");
	if (operation.parent !== undefined) {
		const clearable = action === "update";
		assert(
			isItemId(operation.parent) || (clearable && operation.parent === ""),
			`parent must be a backlog item ID${clearable ? ' or "" to clear it' : ""}`,
		);
	}
	if (operation.dependsOn !== undefined) {
		const clearable = action === "update";
		assert(
			Array.isArray(operation.dependsOn) &&
				(clearable || operation.dependsOn.length > 0) &&
				operation.dependsOn.length <= MAX_DEPENDENCIES &&
				operation.dependsOn.every(isItemId),
			`dependsOn must list 1-${MAX_DEPENDENCIES} backlog item IDs${clearable ? ", or [] to clear it" : ""}`,
		);
	}
	switch (action) {
		case "read":
			assert(operation.section === undefined || operation.threadId === undefined, "read accepts either section or threadId, not both");
			assert(operation.section === undefined || operation.section === "messages" || operation.section === "checkpoints" || operation.section === "deliveries", "expected messages, checkpoints or deliveries section");
			assert(operation.threadId === undefined || (typeof operation.threadId === "string" && operation.threadId.trim()), "expected threadId from read");
			return;
		case "list":
			assert(operation.pr === undefined || typeof operation.pr === "string", "pr must be a GitHub PR URL or owner/repo#number");
			assert(operation.repo === undefined || (typeof operation.repo === "string" && operation.repo.trim()), "repo must be a path");
			assert(
				operation.statuses === undefined ||
					(Array.isArray(operation.statuses) && operation.statuses.length > 0 && operation.statuses.every(isBacklogStatus)),
				`statuses must list values from ${BACKLOG_STATUSES.join(", ")}`,
			);
			assert(operation.query === undefined || typeof operation.query === "string", "query must be a string");
			assert(operation.blocked === undefined || typeof operation.blocked === "boolean", "blocked must be a boolean");
			return;
		case "update":
			assert(
				operation.title !== undefined ||
					operation.body !== undefined ||
					operation.status !== undefined ||
					operation.rigor !== undefined || operation.supervision !== undefined ||
					operation.assignedTo !== undefined ||
					operation.repos !== undefined ||
					operation.parent !== undefined ||
					operation.dependsOn !== undefined,
				"update requires title, body, status, assignedTo, rigor, supervision, repos, parent, or dependsOn",
			);
			assert(operation.body === undefined || operation.revision !== undefined, "replacing body requires revision from read");
			return;
		case "message":
		case "reply":
		case "append":
			if (action === "message") {
				assert(operation.threadId === undefined || (typeof operation.threadId === "string" && operation.threadId.trim()), "expected threadId from read");
				assert(operation.needsReply === undefined || typeof operation.needsReply === "boolean", "needsReply must be a boolean");
			}
			if (action === "reply") {
				assert(typeof operation.threadId === "string" && operation.threadId, "reply requires threadId from read");
				assert(Number.isSafeInteger(operation.version) && Number(operation.version) > 0, "reply requires version from read");
			}
			assert(typeof operation.text === "string" && operation.text.trim(), "text must be non-empty");
			validateBody(operation.text, "text");
			return;
	}
}

/** Resolves repository paths to labels; filesystem lookups happen here, outside the store lock. */
function resolveRepos(operation: BacklogOperation, context: OperationContext): BacklogOperation {
	const label = (repo: string) => repoLabel(repo, context.cwd, context.home);
	if (operation.action === "list") {
		const repo = (operation.repo as string | undefined) ?? (operation.pr !== undefined ? ALL_REPOS : undefined);
		return { ...operation, repo: repo === ALL_REPOS ? ALL_REPOS : label(repo ?? context.cwd) };
	}
	if (operation.repos === undefined) return operation;
	return { ...operation, repos: [...new Set((operation.repos as string[]).map(label))] };
}

export function currentRepo(context: OperationContext): string {
	return repoLabel(context.cwd, context.cwd, context.home);
}

/** Only unfinished implementation can be blocked. */
function blockers(snapshot: StoreSnapshot, item: BacklogItem): string[] {
	if (item.status !== "open" && item.status !== "in_progress") return [];
	return (item.dependsOn ?? []).filter((id) => !dependencySatisfied(snapshot.items.get(id)?.item));
}

export function statusSummary(snapshot: StoreSnapshot, repo: string): string | undefined {
	let open = 0, working = 0, review = 0;
	for (const { item } of snapshot.items.values()) {
		if (!item.repos.includes(repo)) continue;
		if (item.status === "open") open++;
		if (item.status === "in_progress") working++;
		if (item.status === "in_review") review++;
	}
	return open || working || review ? `${open} · ${working}${review ? ` · ${review} in review` : ""}` : undefined;
}

function summary(snapshot: StoreSnapshot, item: BacklogItem): string {
	const blocking = blockers(snapshot, item);
	const status = blocking.length ? `${item.status}, blocked by ${blocking.join(", ")}` : item.status;
	const assignment = item.assignedTo ? `, assigned to ${item.assignedTo}` : "";
	return `${item.id} [${status}${assignment}] ${item.title}`;
}

function itemLine(snapshot: StoreSnapshot, item: BacklogItem, showRepos: boolean): string {
	const line = summary(snapshot, item);
	return showRepos ? `${line} · ${item.repos.join(", ")}` : line;
}

function compareItems(left: BacklogItem, right: BacklogItem): number {
	return (
		STATUS_ORDER[left.status] - STATUS_ORDER[right.status] ||
		left.created.localeCompare(right.created) ||
		left.id.localeCompare(right.id)
	);
}

function findItems(snapshot: StoreSnapshot, predicate: (item: BacklogItem) => boolean): BacklogItem[] {
	return [...snapshot.items.values()].map(({ item }) => item).filter(predicate);
}

function childrenOf(snapshot: StoreSnapshot, id: string): BacklogItem[] {
	return findItems(snapshot, (item) => item.parent === id);
}

function isTerminal(item: BacklogItem): boolean {
	return TERMINAL_STATUSES.includes(item.status);
}

function dependentsOf(snapshot: StoreSnapshot, id: string): BacklogItem[] {
	return findItems(snapshot, (item) => item.dependsOn?.includes(id) === true);
}

/** Whether following `edges` from `start` reaches `target`; tolerates missing items and cycles from hand-edited files. */
function reaches(start: readonly string[], target: string, edges: (id: string) => readonly string[]): boolean {
	const seen = new Set<string>();
	const pending = [...start];
	for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
		if (id === target) return true;
		if (seen.has(id)) continue;
		seen.add(id);
		pending.push(...edges(id));
	}
	return false;
}

function listItems(snapshot: StoreSnapshot, operation: BacklogOperation): string {
	const allRepos = operation.repo === ALL_REPOS;
	const repo = allRepos ? undefined : (operation.repo as string);
	const pr = operation.pr === undefined ? undefined : pullRequestUrl(operation.pr as string);
	const statuses = (operation.statuses as BacklogStatus[] | undefined) ?? (pr ? BACKLOG_STATUSES : ACTIVE_STATUSES);
	const query = (operation.query as string | undefined)?.toLowerCase();
	const parent = operation.parent as string | undefined;
	const blocked = operation.blocked as boolean | undefined;
	const items = findItems(
		snapshot,
		(item) =>
			(!repo || item.repos.includes(repo)) &&
			statuses.includes(item.status) &&
			(!pr || item.bakery?.pullRequests?.some(ref => ref.url === pr) === true) &&
			(operation.assignedTo === undefined || (item.assignedTo ?? "") === operation.assignedTo) &&
			(!parent || item.parent === parent) &&
			(blocked === undefined || (blockers(snapshot, item).length > 0) === blocked) &&
			(!query || item.title.toLowerCase().includes(query) || item.body.toLowerCase().includes(query)),
	).sort(compareItems);
	const scope = repo ?? "all repositories";
	let rendered: string[];
	if (parent) {
		rendered = items.map((item) => itemLine(snapshot, item, allRepos || item.repos.length > 1));
	} else {
		const itemIds = new Set(items.map((item) => item.id));
		const parents = items.filter((item) => !item.parent);
		const orphans = items.filter((item) => item.parent !== undefined && !itemIds.has(item.parent));
		const childrenByParent = new Map<string, BacklogItem[]>();
		for (const item of items) {
			if (!item.parent || !itemIds.has(item.parent)) continue;
			const group = childrenByParent.get(item.parent);
			if (group) group.push(item);
			else childrenByParent.set(item.parent, [item]);
		}
		rendered = [];
		function render(item: BacklogItem, indent: string) {
			rendered.push(indent + itemLine(snapshot, item, allRepos || item.repos.length > 1));
			for (const child of childrenByParent.get(item.id) ?? []) render(child, indent + "  ");
		}
		for (const root of [...parents, ...orphans]) render(root, "");
	}
	const lines = rendered.length
		? [`backlog items for ${scope} (${items.length}):`, ...rendered]
		: [`no matching backlog items for ${scope}`];
	for (const [id, error] of snapshot.errors) lines.push(`malformed backlog item ${id}: ${error}`);
	return lines.join("\n");
}

function readItem(snapshot: StoreSnapshot, stored: StoredItem, operation: BacklogOperation): string {
	const { item } = stored;
	const { section, threadId } = operation;
	if (section === "checkpoints" || section === "deliveries") {
		const lines = [`${item.id} ${section}:`];
		if (section === "checkpoints") {
			for (const r of item.bakery?.integrations?.slice().reverse() ?? []) lines.push(`integrated ${r.child} ${r.commit} into ${r.into}`);
			for (const point of item.bakery?.checkpoints?.slice().reverse() ?? []) {
				const accepted = acceptedAt(snapshot, item.id, point);
				lines.push(`checkpoint ${point.at} · ${point.repo} ${point.branch} ${point.commit} → ${point.recipient}${accepted ? ` accepted at ${accepted}` : " published"}`,
					...point.pullRequests?.map(ref => ref.url) ?? [], point.summary, `validation: ${point.validation}`, `integration: ${point.integration}`);
			}
		} else {
			for (const result of item.bakery?.completions?.slice().reverse() ?? []) {
				lines.push(`completion ${result.at}`, result.summary, `validation: ${result.validation}`, `integration: ${result.integration}`);
			}
			for (const delivery of item.bakery?.deliveries?.slice().reverse() ?? []) {
				lines.push(`delivery ${delivery.at} · ${[delivery.repo, delivery.branch, delivery.commit].filter(Boolean).join(" ")}`,
					...delivery.pullRequests?.map(ref => ref.url) ?? [], delivery.summary, `validation: ${delivery.validation}`);
				if (delivery.integration) lines.push(`integration: ${delivery.integration}`);
				if (delivery.cleanup) lines.push(`cleanup: ${delivery.cleanup}`);
			}
		}
		return lines.length === 1 ? `${lines[0]} none` : lines.join("\n");
	}
	const messages = readMessages(snapshot, item, operation);
	if (threadId) return messages.join("\n");
	if (section === "messages") return `${item.id} messages:\n${messages.join("\n") || "none"}`;
	return readCurrent(snapshot, stored, messages);
}

function readMessages(snapshot: StoreSnapshot, item: BacklogItem, { section, threadId }: BacklogOperation): string[] {
	const inbox = item.bakery?.threads?.filter(thread => !thread.participants) ?? [];
	const threads = [...inbox, ...conversations(snapshot, item.id)];
	const outstanding = new Map(pending(snapshot).map(entry => [entry.thread, entry.recipient]));
	if (section === "messages") threads.reverse().sort((a, b) => b.messages.at(-1)!.at.localeCompare(a.messages.at(-1)!.at));
	const messages: string[] = [];
	for (const thread of threads) {
		if (threadId !== undefined && thread.id !== threadId) continue;
		const recipient = outstanding.get(thread);
		if (!section && !threadId && !recipient) continue;
		const latest = thread.messages.at(-1)!;
		const label = thread.participants ? `message (${thread.participants.join(" ↔ ")})` : `${thread.kind} (${item.id} ↔ human)`;
		const state = thread.closed ? `closed: ${thread.closed}` : recipient ? `awaiting ${recipient}` :
			thread.participants ? "no reply owed" : latest.action === "answer" ? "answered" : "inactive";
		messages.push(`${label} threadId: ${thread.id} · version: ${thread.messages.length} · ${state}`);
		if (threadId) {
			for (const message of thread.messages) {
				messages.push(`  ${message.at} ${message.author} ${message.action}${message.needsReply ? " (needsReply)" : ""}: ${message.text}`);
			}
			return messages;
		}
		const preview = latest.text.replace(/\s+/g, " ").trim();
		messages.push(`  ${latest.at} ${latest.author}: ${preview.length > 160 ? preview.slice(0, 159) + "…" : preview}`);
	}
	assert(!threadId, `no matching thread on ${item.id}`);
	return messages;
}

function readCurrent(snapshot: StoreSnapshot, { item, revision }: StoredItem, messages: string[]): string {
	const describe = (id: string) => {
		const found = snapshot.items.get(id)?.item;
		return found ? summary(snapshot, found) : `${id} (not found)`;
	};
	const lines = [summary(snapshot, item), `rigor: ${item.rigor ?? "standard"}`];
	const policy = describePolicy(item);
	if (policy) lines.push(policy);
	if (item.parent) lines.push(`parent: ${describe(item.parent)}`);
	lines.push(`repos: ${item.repos.join(", ")}`, `created: ${item.created} · updated: ${item.updated}`);
	if (item.createdInSession) lines.push(`created in session: ${item.createdInSession}`);
	lines.push(`revision: ${revision}`);
	const supervision = describePRs(item);
	if (supervision) lines.push(supervision);
	const ids = (items: BacklogItem[]) => items.sort(compareItems).map((found) => found.id);
	const sections: [string, readonly string[]][] = [
		["children", ids(childrenOf(snapshot, item.id))],
		["depends on", item.dependsOn ?? []],
		["dependents", ids(dependentsOf(snapshot, item.id))],
	];
	for (const [heading, related] of sections) {
		if (related.length) lines.push(`${heading} (${related.length}):`, ...related.map((id) => `  ${describe(id)}`));
	}
	const wait = item.bakery?.wait;
	if (wait) lines.push(`suspended: ${wait.reason}`);
	const landing = item.bakery?.landing;
	if (landing) lines.push(`pending ${landing.checkpoint ? "checkpoint" : landing.deliver ? "deliver" : "finish"}: ${landing.commit} → ${landing.target}`);
	if (item.bakery?.pausedAt) lines.push(`paused: ${item.bakery.pausedAt}`);
	lines.push(...messages);
	return item.body ? `${lines.join("\n")}\n\n${item.body}` : lines.join("\n");
}

function appendLog(
	{ id, body }: BacklogItem,
	text: string,
	now: string,
	sessionId: string | undefined,
	action: "append" | "update",
): string {
	const log = /^## Log$/m.test(body) ? body : `${body}${body ? "\n\n" : ""}## Log`;
	const heading = `### ${now}${sessionId ? ` (session ${sessionId})` : ""}`;
	const prefix = `${log}\n\n${heading}\n\n`;
	const entry = text.trim();
	const available = MAX_BODY_BYTES - bytes(prefix);
	if (bytes(entry) > available) {
		let recovery = "Read the item and `update` the body to summarize older logs.";
		if (action === "append" && available > 0) {
			recovery = `Append at most ${available} UTF-8 bytes, or \`read\` the item and \`update\` the body to summarize older logs.`;
		}
		throw new Error(
			`Backlog item ${id} would exceed ${MAX_BODY_BYTES.toLocaleString("en-US")} bytes. Nothing was saved. ${recovery} ` +
			"If the plan contains distinct work items, propose tracking them as children and keep the overall plan in the parent.",
		);
	}
	return prefix + entry;
}

export function clearReopenedGuidance(item: BacklogItem, now: string, sessionId?: string) {
	if (!item.guidance) return;
	item.body = appendLog(item, `Reopened. Cleared local evaluator guidance:\n\n${item.guidance}`, now, sessionId, "update");
	delete item.guidance;
}

function inSubtree(snapshot: StoreSnapshot, id: string, root: string): boolean {
	return reaches([id], root, key => {
		const parent = snapshot.items.get(key)?.item.parent;
		return parent ? [parent] : [];
	});
}

export function restoreResponsibility(item: BacklogItem, now: string) {
	const data = item.bakery ??= {};
	const delivery = data.deliveries?.at(-1);
	if (item.status === "done") clearReopenedGuidance(item, now);
	item.updated = now;
	item.status = "in_review";
	data.followUp = true;
	if (!data.branch && delivery?.commit) data.start = delivery.commit;
}

function ownsPublication(item: BacklogItem) {
	return !!item.bakery?.pullRequests?.length;
}

function provisionedPrRoot(snapshot: StoreSnapshot, item: BacklogItem) {
	return !!item.bakery?.branch && !branchParent(snapshot, item) && policy(item.repos[0]) === "pr";
}

function protectDelivery(snapshot: StoreSnapshot, previous: BacklogItem, item: BacklogItem) {
	const changedRole = previous.parent !== item.parent || previous.repos[0] !== item.repos[0] ||
		(previous.assignedTo === "bakery") !== (item.assignedTo === "bakery") || nonCode(previous.title) !== nonCode(item.title);
	if (!changedRole) return;
	assert(previous.status !== "in_review" || ownsPublication(previous), "Cannot change the delivery role of an item in review");
	assert(!ownsPublication(previous), "Cannot change the delivery role of a PR owner");
	if (nonCode(previous.title) !== nonCode(item.title)) {
		assert(!provisionedPrRoot(snapshot, previous), "Cannot change the delivery role of a provisioned PR branch");
	}
	for (const { item: child } of snapshot.items.values()) {
		if (child.parent === item.id && ownsPublication(child)) {
			assert(item.assignedTo !== "bakery" || child.repos[0] !== item.repos[0], "Cannot turn a PR owner into a same-home handoff");
		}
		if (child.bakery?.deliveries?.some(d => d.branch === `bakery-${child.id}` && !d.pullRequests?.length)) {
			assert((child.id !== item.id || previous.parent === item.parent) &&
				handoffRoot(snapshot, child) === handoffRoot(snapshot, child, item), "Cannot change the delivery role of a handed-off subtree");
		}
	}
}

function authorizeWorker(snapshot: StoreSnapshot, root: BacklogItem, op: BacklogOperation, repo: string): void {
	assert(process.env.BAKERY_MODE === "task" && !process.env[SUBAGENT_TOKEN_ENV], "Only active Bakery task workers can modify backlog items; assistants can only list and read");
	assert(root.assignedTo === "bakery" && !isTerminal(root) && !root.bakery?.wait &&
		(root.status !== "in_review" || root.bakery?.followUp), "Inactive Bakery assignment");
	const session = root.bakery?.sessions?.at(-1);
	assert(session && session === process.env.BAKERY_SESSION, "Missing or stale Bakery session");
	assert(root.repos[0] === repo, "Bakery assignment repository mismatch");
	assert(op.action === "add" || op.action === "update" || op.action === "append", `Bakery cannot ${op.action}`);
	const inScope = (id: string) => inSubtree(snapshot, id, root.id);
	const target = snapshot.items.get(op.id as string)?.item;
	if (op.action !== "add") {
		assert(target && inScope(target.id), "Item outside Bakery assignment");
		assert(op.repos === undefined, "Bakery cannot change repository labels");
		if (op.assignedTo !== undefined) {
			assert(op.assignedTo === "bakery" && Object.keys(op).every(key => ["action", "id", "assignedTo"].includes(key)),
				"Bakery delegation requires an assignment-only update to bakery");
			assert(target.parent === root.id && target.status === "open" && target.assignedTo === undefined,
				"Bakery can only delegate unassigned open direct children");
		}
		if (typeof op.title === "string") assert(nonCode(op.title) === nonCode(target.title), "Bakery cannot change delivery scope");
	} else {
		assert(op.assignedTo === undefined || op.assignedTo === "", "Bakery children must inherit assignment or be unassigned");
	}
	if (op.action === "append") return;
	if (target === root && op.dependsOn !== undefined) {
		assert(!blockers(snapshot, root).length, "Cannot remove outstanding assignment prerequisites");
	}
	if (op.action === "add" || op.parent !== undefined) {
		const parent = snapshot.items.get(op.parent as string)?.item;
		assert(target !== root && parent && inScope(parent.id), "Bakery requires a parent within the assignment and cannot move its root");
		assert(!isTerminal(parent), "Bakery cannot delegate to a terminal parent");
		const home = target?.repos[0] ?? (op.repos as string[] | undefined)?.[0] ?? repo;
		assert(parent === root || (home === repo && parent.repos[0] === repo), "Bakery can only delegate cross-repository work as a direct child");
	}
	if (op.status !== undefined) {
		assert(op.status !== "done", "Bakery cannot mark items done through backlog");
		assert(target !== root || op.status === "in_progress", "Bakery cannot stop or reopen its assignment through backlog");
		assert(!target || !isTerminal(target), "Bakery cannot change terminal status");
		if (target && op.status === "dropped") {
			assert(dependentsOf(snapshot, target.id).every(isTerminal), "Cannot drop an active prerequisite");
			assert(childrenOf(snapshot, target.id).every(isTerminal), "Move or drop unfinished children first");
		}
	}
	if (op.dependsOn !== undefined) {
		const ids = op.dependsOn as string[];
		for (const id of ids) {
			if (target?.dependsOn?.includes(id)) continue;
			assert(inScope(id), "Dependency outside Bakery assignment");
			assert(snapshot.items.get(id)?.item.status !== "dropped", "Cannot depend on a dropped item");
		}
		for (const id of target?.dependsOn ?? []) assert(ids.includes(id) || inScope(id), "Dependency outside Bakery assignment");
	}
}

/** Hierarchy edges point to unfinished children: parents need them to finish first. */
function checkWorkerEdges(snapshot: StoreSnapshot, item: BacklogItem, previous?: BacklogItem): void {
	if (isTerminal(item)) return;
	const edges = (id: string) => {
		const node = snapshot.items.get(id)?.item;
		if (!node || isTerminal(node)) return [];
		return [...blockers(snapshot, node), ...childrenOf(snapshot, id).filter(child => !isTerminal(child) && child.status !== "in_review").map(child => child.id)];
	};
	if (item.parent && item.parent !== previous?.parent) {
		assert(!reaches([item.id], item.parent, edges), "Parent would create a dependency deadlock");
	}
	const added = blockers(snapshot, item).filter(id => !previous?.dependsOn?.includes(id));
	assert(!reaches(added, item.id, edges), "Dependency would create a hierarchy deadlock");
}

/** Validates the whole batch, applies it in memory, and writes only if every operation succeeds. */
export async function runBacklogOperations(
	store: BacklogStore,
	operations: readonly BacklogOperation[],
	context: OperationContext,
): Promise<string[]> {
	assert(operations.length > 0 && operations.length <= MAX_BATCH_SIZE, `operations must contain 1-${MAX_BATCH_SIZE} items`);
	for (const operation of operations) validateOperation(operation);
	const requests: ReplyRequest[] = [];
	const resolved = operations.map((operation) => resolveRepos(operation, context));
	const current = currentRepo(context);
	const mutating = operations.some((operation) => operation.action !== "list" && operation.action !== "read");

	const run = async (store: BacklogStore): Promise<string[]> => {
		const guard = mutating && !context.scheduler ? bakeryGuard(context.origin ?? sessionOrigin(context.cwd), context.home) : undefined;
		const pins: (() => void)[] = [];
		const snapshot = await store.load();
		if (mutating) context.beforeWrite?.(snapshot);
		const worker = workerId();
		const writes = new Map<string, string>();
		const deletes = new Set<string>();
		const now = timestamp(context.now);
		const lines: string[] = [];
		const terminalTransitions = new Set<string>();
		const startedChildren = new Set<string>();

		const existing = (id: string) => {
			const error = snapshot.errors.get(id);
			assert(error === undefined, `backlog item ${id} is malformed: ${error}`);
			const stored = snapshot.items.get(id);
			assert(stored, `backlog item not found: ${id}`);
			return stored;
		};
		const save = (item: BacklogItem, startPaused = false): string => {
			assertAvailable(snapshot, item.id, ...(item.parent ? [item.parent] : []), ...item.dependsOn ?? []);
			const previous = snapshot.items.get(item.id)?.item;
			if (startPaused) {
				assert(item.assignedTo === "bakery" && previous?.assignedTo !== "bakery", "startPaused requires a new Bakery assignment");
				(item.bakery ??= {}).pausedAt ??= now;
			}
			const wasProvisioned = previous && provisioned(previous);
			if (guard) {
				if (previous) guard(previous);
				guard(item);
				if (previous && (previous.assignedTo === "bakery") !== (item.assignedTo === "bakery")) {
					for (const child of childrenOf(snapshot, item.id)) guard(child);
				}
			}
			if (previous) protectDelivery(snapshot, previous, item);
			const moved = previous && previous.repos[0] !== item.repos[0];
			if (moved) {
				assert(!previous.bakery?.branch && !previous.bakery?.policy, "Cannot move a provisioned Bakery workspace to another repository");
				for (const child of childrenOf(snapshot, item.id)) {
					if (!child.bakery?.branch && (!child.bakery?.start || child.bakery.start === "default")) continue;
					assert(child.repos[0] !== previous.repos[0] && child.repos[0] !== item.repos[0],
						`Cannot change delivery scope of Bakery child ${child.id} with an existing baseline`);
				}
			}
			if (previous?.bakery?.branch && previous.parent !== item.parent) {
				assert(!!branchParent(snapshot, previous) === !!branchParent(snapshot, item),
					"Cannot switch a provisioned Bakery task between branch and independent delivery");
			}
			const delegated = !previous || previous.assignedTo !== item.assignedTo || previous.parent !== item.parent || moved;
			if (delegated && !item.bakery?.branch) {
				if (item.assignedTo === "bakery" && item.parent) (item.bakery ??= {}).start = delegationStart(item, snapshot, pin => pins.push(pin));
				else if (item.bakery) delete item.bakery.start;
			}
			if (previous && (item.title !== previous.title || item.body !== previous.body)) {
				// A self-edit can extend a reviewed version but never mask intervening input.
				if (worker === item.id && previous.bakery?.reviewed === descriptionKey(previous)) {
					item.bakery!.reviewed = descriptionKey(item);
				} else if (item.bakery) delete item.bakery.reviewed;
			}
			assert(!wasProvisioned || provisioned(item), "Update would erase the last record of Bakery provisioning");
			const content = formatItem(item);
			const revision = revisionOf(content);
			snapshot.items.set(item.id, { item, revision });
			writes.set(item.id, content);
			deletes.delete(item.id);
			return revision;
		};
		const close = (id: string, reason: string, peer?: string) => {
			for (const owner of closeConversations(snapshot, id, reason, peer)) {
				// The item's own threads are persisted with its status or assignment change.
				if (owner.id !== id) save({ ...owner, updated: now });
			}
		};
		const setParent = (item: BacklogItem, parent: string): void => {
			const seen = new Set<string>();
			for (let id: string | undefined = parent; id; id = existing(id).item.parent) {
				assert(id !== item.id, `parent of ${item.id} cannot be itself or one of its descendants`);
				assert(!seen.has(id), `parent cycle involving backlog item ${id}`);
				seen.add(id);
			}
			if (parent && parent !== item.parent) {
				let level = new Set([item.id]);
				for (let depth = seen.size + 1; level.size; depth++) {
					assert(depth <= MAX_DEPTH, `parent ${parent} would exceed maximum backlog depth ${MAX_DEPTH} (root is 1)`);
					if (!snapshot.items.has(item.id)) break;
					const children = new Set<string>();
					for (const { item: child } of snapshot.items.values()) {
						if (child.parent && level.has(child.parent)) children.add(child.id);
					}
					level = children;
				}
			}
			if (parent) item.parent = parent;
			else delete item.parent;
		};
		const setDependsOn = (item: BacklogItem, dependsOn: readonly string[]): void => {
			const ids = [...new Set(dependsOn)];
			if (!ids.length) {
				delete item.dependsOn;
				return;
			}
			for (const id of ids) existing(id);
			const dependenciesOf = (id: string) => snapshot.items.get(id)?.item.dependsOn ?? [];
			assert(!reaches(ids, item.id, dependenciesOf), `${item.id} cannot depend on itself or on items that depend on it`);
			item.dependsOn = ids;
		};

		for (const operation of resolved) {
			const supervision = operation.supervision as BacklogItem["supervision"] | "default";
			if (supervision !== undefined || operation.startPaused) {
				assert(context.interactive && context.sessionId && !worker && !process.env[SUBAGENT_TOKEN_ENV],
					`Setting ${operation.startPaused ? "startPaused" : "supervision"} requires an interactive Pi session`);
			}
			if (worker && operation.action !== "list" && operation.action !== "read") {
				assertAvailable(snapshot, worker);
				authorizeWorker(snapshot, existing(worker).item, operation, current);
			}
			switch (operation.action) {
				case "list":
					lines.push(listItems(snapshot, operation));
					break;
				case "read":
					lines.push(readItem(snapshot, existing(operation.id as string), operation));
					break;
				case "message": {
					assert(context.interactive && context.sessionId && !process.env[SUBAGENT_TOKEN_ENV], "Messages require an interactive Pi session");
					const { item } = existing(operation.id as string);
					guard?.(item);
					const thread = sendMessage(snapshot, `session:${context.sessionId}`, item.id, operation.text as string,
						operation.threadId as string | undefined, operation.needsReply as boolean | undefined);
					if (operation.needsReply) requests.push({
						id: item.id, title: item.title, threadId: thread.id, messageId: thread.messages.at(-1)!.id!,
						previousReply: [...thread.messages].reverse().find(m => m.author === item.id)?.id,
					});
					lines.push(`messaged ${item.id} threadId: ${thread.id} (revision ${save({ ...item, updated: now })})`);
					break;
				}
				case "reply": {
					assert(context.interactive && context.sessionId && !process.env[SUBAGENT_TOKEN_ENV], "Replies require an interactive Pi session");
					const { item } = existing(operation.id as string);
					guard?.(item);
					respond(snapshot, item.id, operation.threadId as string, operation.version as number, `session:${context.sessionId}`, "answer", operation.text as string);
					lines.push(`replied to ${item.id} thread ${operation.threadId} (revision ${save({ ...item, updated: now })})`);
					break;
				}
				case "add": {
					const id = newItemId((candidate) => snapshot.items.has(candidate) || snapshot.errors.has(candidate) || deletes.has(candidate));
					const item: BacklogItem = {
						id,
						title: (operation.title as string).trim(),
						status: (operation.status as BacklogStatus | undefined) ?? "open",
						repos: (operation.repos as string[] | undefined) ?? [current],
						created: now,
						updated: now,
						...(context.sessionId ? { createdInSession: context.sessionId } : {}),
						body: ((operation.body as string | undefined) ?? "").trim(),
					};
					if (operation.parent !== undefined) setParent(item, operation.parent as string);
					if (operation.dependsOn !== undefined) setDependsOn(item, operation.dependsOn as string[]);
					const parent = item.parent ? existing(item.parent).item : undefined;
					item.rigor = (operation.rigor as BacklogItem["rigor"]) ?? parent?.rigor ?? "standard";
					const override = supervision ?? parent?.supervision;
					if (override && override !== "default") item.supervision = override;
					const assignee = operation.assignedTo ?? parent?.assignedTo;
					if (assignee) item.assignedTo = assignee as string;
					if (isTerminal(item)) terminalTransitions.add(id);
					if (item.status === "in_progress" || item.status === "done") startedChildren.add(id);
					lines.push(`added ${id} (revision ${save(item, operation.startPaused === true)})`);
					if (worker) checkWorkerEdges(snapshot, item);
					break;
				}
				case "update": {
					const stored = existing(operation.id as string);
					assert(
						operation.revision === undefined || operation.revision === stored.revision,
						`backlog item ${stored.item.id} changed since revision ${String(operation.revision)}; read it again`,
					);
					const item = { ...stored.item, updated: now };
					if (item.bakery) item.bakery = { ...item.bakery };
					if (operation.title !== undefined) item.title = (operation.title as string).trim();
					if (operation.body !== undefined) item.body = (operation.body as string).trim();
					if (operation.status !== undefined) item.status = operation.status as BacklogStatus;
					if (stored.item.status === "done" && !isTerminal(item)) clearReopenedGuidance(item, now, context.sessionId);
					if (operation.rigor !== undefined) item.rigor = operation.rigor as BacklogItem["rigor"];
					if (supervision !== undefined) {
						assert(!provisioned(item), "Cannot change supervision after provisioning");
						if (supervision === "default") delete item.supervision;
						else item.supervision = supervision;
					}
					if (operation.assignedTo === "") delete item.assignedTo;
					else if (operation.assignedTo !== undefined) item.assignedTo = operation.assignedTo as string;
					if (operation.repos !== undefined) item.repos = operation.repos as string[];
					if (operation.parent !== undefined) setParent(item, operation.parent as string);
					if (operation.dependsOn !== undefined) setDependsOn(item, operation.dependsOn as string[]);
					const prior = stored.item;
					const finishing = !isTerminal(prior) && isTerminal(item);
					const prOwner = ownsPublication(prior);
					if ((prOwner || prior.status === "in_review") && item.status !== prior.status) {
						assert(context.interactive && context.sessionId && !worker && !process.env[SUBAGENT_TOKEN_ENV],
							"PR owner status changes require an interactive session");
						assert(finishing && item.status === "dropped", "Only Bakery finish can complete delivered work");
						assert((!item.bakery?.followUp || item.bakery.wait) && !item.bakery?.pausedAt && !freshRecipients(snapshot).has(item.id),
							"Outstanding PR follow-up");
						if (item.bakery) {
							delete item.bakery.wait;
							delete item.bakery.followUp;
						}
					}
					const assigned = item.assignedTo === "bakery";
					const wasAssigned = prior.assignedTo === "bakery";
					if (item.status === "done" && (prior.status !== "done" || (assigned && !wasAssigned)) &&
						(assigned || wasAssigned) && !prOwner && !nonCode(prior.title)) {
						assert(!provisionedPrRoot(snapshot, prior), "PR delivery requires Bakery finish before interactive completion");
					}
					if (finishing && (item.status === "done" || prOwner || prior.status === "in_review")) {
						assert(!pending(snapshot).some(q => q.origin === item.id || q.recipient === item.id), "Outstanding questions or message replies");
					}
					if (stored.item.parent !== item.parent || (stored.item.assignedTo === "bakery") !== (item.assignedTo === "bakery")) {
						// Persist projected legacy routes before changing the ancestry that determines them.
						for (const { item: descendant, revision } of snapshot.items.values()) {
							if (!descendant.parent || !descendant.bakery?.threads?.length) continue;
							if (inSubtree(snapshot, descendant.parent, item.id) && revisionOf(formatItem(descendant)) !== revision) save(descendant);
						}
					}
					if (stored.item.assignedTo === "bakery" && item.assignedTo !== "bakery") {
						close(item.id, `${item.id} lost its Bakery assignment`);
					} else if (finishing) {
						close(item.id, `${item.id} marked ${item.status}`);
					} else if (stored.item.parent && stored.item.parent !== item.parent) {
						close(item.id, `${item.id} changed parent`, stored.item.parent);
					}
					if (finishing) terminalTransitions.add(item.id);
					if (operation.status === "in_progress" || operation.status === "done") startedChildren.add(item.id);
					lines.push(`updated ${item.id} (revision ${save(item, operation.startPaused === true)})`);
					if (worker) checkWorkerEdges(snapshot, item, stored.item);
					break;
				}
				case "append": {
					const stored = existing(operation.id as string);
					const body = appendLog(stored.item, operation.text as string, now, context.sessionId, "append");
					lines.push(`appended to ${stored.item.id} (revision ${save({ ...stored.item, body, updated: now })})`);
					break;
				}
				case "delete": {
					const id = operation.id as string;
					const { item } = existing(id);
					guard?.(item);
					assert(!ownsPublication(item) && item.status !== "in_review", "Cannot delete a PR owner or item in review");
					const children = childrenOf(snapshot, id).map((child) => child.id);
					assert(!children.length, `backlog item ${id} has children (${children.join(", ")}); delete them or clear their parent first`);
					const dependents = dependentsOf(snapshot, id).map((dependent) => dependent.id);
					assert(
						!dependents.length,
						`backlog item ${id} has dependents (${dependents.join(", ")}); delete them or remove ${id} from their dependsOn first`,
					);
					assert(!item.guidance, `cannot delete backlog item ${id} with local guidance`);
					assert(!item.bakery?.threads?.some(thread => thread.participants), `cannot delete backlog item ${id} with message history; drop it instead`);
					close(id, `${id} deleted`);
					snapshot.items.delete(id);
					writes.delete(id);
					deletes.add(id);
					lines.push(`deleted ${id}`);
					break;
				}
			}
		}

		for (const id of startedChildren) {
			const child = snapshot.items.get(id)?.item;
			if (!child || !["in_progress", "done"].includes(child.status)) continue;
			const seen = new Set([child.id]);
			let parentId = child.parent;
			while (parentId) {
				assert(!seen.has(parentId), `parent cycle involving backlog item ${parentId}`);
				seen.add(parentId);
				const parent = snapshot.items.get(parentId)?.item;
				if (!parent) break;
				parentId = parent.parent;
				if (parent.status !== "open") continue;
				const body = appendLog(
					parent,
					`Marked in_progress because descendant ${child.id} is ${child.status}. This tracks progress, not approval; it does not authorize the parent’s plan or other children.`,
					now,
					context.sessionId,
					"update",
				);
				const revision = save({ ...parent, status: "in_progress", body, updated: now });
				lines.push(
					`Marked parent ${parent.id} in_progress to reflect descendant ${child.id} progress (revision ${revision}). This does not approve or authorize additional work.`,
				);
			}
		}
		for (const id of terminalTransitions) {
			const owner = snapshot.items.get(id)?.item;
			if (!owner || !isTerminal(owner) || (!ownsPublication(owner) && owner.assignedTo !== "bakery")) continue;
			if (owner.status === "dropped") {
				assert(dependentsOf(snapshot, id).every(isTerminal), "Cannot drop an active prerequisite");
			}
			for (const { item } of snapshot.items.values()) {
				if (isTerminal(item)) continue;
				assert(!inSubtree(snapshot, item.id, id), `Unfinished descendant ${item.id}`);
			}
		}
		const parents = new Set(
			[...terminalTransitions]
				.map((id) => snapshot.items.get(id)?.item.parent)
				.filter((id): id is string => id !== undefined),
		);
		for (const id of parents) {
			const parent = snapshot.items.get(id)?.item;
			if (!parent || isTerminal(parent) || parent.status === "in_review") continue;
			const children = childrenOf(snapshot, id);
			if (!children.length || !children.every(isTerminal)) continue;
			const advice = worker ? "" : " Read the parent and check its Done criteria and remaining parent-level work. Mark it done if complete; otherwise record what remains and set its status to reflect that work.";
			lines.push(`Parent ${parent.id} [${parent.status}] ${parent.title}: all children are done or dropped.${advice}`);
		}

		// Pin Git objects only after every operation and implicit write is authorized.
		assertAvailable(snapshot, ...writes.keys(), ...deletes);
		if (mutating) await store.commit(writes, deletes);
		for (const pin of pins) pin();
		return lines;
	};

	const lines = await (mutating ? store.withLock(run) : run(store));
	for (const request of requests) context.onRequest?.(request);
	return lines;
}
