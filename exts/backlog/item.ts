import { createHash, randomInt } from "node:crypto";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { parseBakery, type BakeryData } from "./threads.ts";

export const MAX_DEPTH = 5;
export const BACKLOG_STATUSES = ["open", "in_progress", "in_review", "done", "dropped"] as const;
export type BacklogStatus = (typeof BACKLOG_STATUSES)[number];

export interface BacklogItem {
	id: string;
	title: string;
	status: BacklogStatus;
	repos: string[];
	created: string;
	updated: string;
	createdInSession?: string;
	assignedTo?: string;
	rigor?: "standard" | "thorough";
	supervision?: "supervised" | "autonomous";
	parent?: string;
	dependsOn?: string[];
	guidance?: string;
	bakery?: BakeryData;
	body: string;
}

export function dependencySatisfied(item: BacklogItem | undefined): boolean {
	return item?.status === "done" || item?.status === "in_review";
}

export interface ItemReference {
	id: string;
	title: string;
}

export interface StoredItem {
	item: BacklogItem;
	revision: string;
}

const ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const ID_LENGTH = 6;
const ITEM_FILE = /^([0-9a-hjkmnp-tv-z]{6})\.md$/;

export function isBacklogStatus(value: unknown): value is BacklogStatus {
	return typeof value === "string" && (BACKLOG_STATUSES as readonly string[]).includes(value);
}

export function isAssignee(value: unknown): value is string {
	return typeof value === "string" && !!value && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
}

export function isItemId(value: unknown): value is string {
	return typeof value === "string" && ITEM_FILE.test(`${value}.md`);
}

export function newItemId(taken: (id: string) => boolean): string {
	for (;;) {
		const id = Array.from({ length: ID_LENGTH }, () => ID_ALPHABET[randomInt(ID_ALPHABET.length)]).join("");
		if (!taken(id)) return id;
	}
}

export function timestamp(date = new Date()): string {
	return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function revisionOf(content: string): string {
	return createHash("sha256").update(content).digest("hex").slice(0, 12);
}

/** Frontmatter strings are JSON-quoted, which YAML parses verbatim. */
export function formatItem(item: BacklogItem): string {
	const lines = [
		"---",
		`title: ${JSON.stringify(item.title)}`,
		`status: ${item.status}`,
		"repos:",
		...item.repos.map((repo) => `  - ${JSON.stringify(repo)}`),
		`created: ${JSON.stringify(item.created)}`,
		`updated: ${JSON.stringify(item.updated)}`,
	];
	if (item.createdInSession) lines.push(`createdInSession: ${JSON.stringify(item.createdInSession)}`);
	if (item.assignedTo) lines.push(`assignedTo: ${JSON.stringify(item.assignedTo)}`);
	if (item.rigor) lines.push(`rigor: ${item.rigor}`);
	if (item.supervision) lines.push(`supervision: ${item.supervision}`);
	if (item.parent) lines.push(`parent: ${JSON.stringify(item.parent)}`);
	if (item.dependsOn?.length) lines.push("dependsOn:", ...item.dependsOn.map((id) => `  - ${JSON.stringify(id)}`));
	if (item.guidance) lines.push(`guidance: ${JSON.stringify(item.guidance)}`);
	if (item.bakery) lines.push(`bakery: ${JSON.stringify(JSON.stringify(item.bakery))}`);
	lines.push("---", "");
	const frontmatter = lines.join("\n");
	return item.body ? `${frontmatter}\n${item.body}\n` : frontmatter;
}

export function parseItem(id: string, content: string): BacklogItem {
	const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content);
	const { title, repos, created, updated, createdInSession, assignedTo, rigor, supervision, parent, dependsOn, guidance } = frontmatter;
	const status = frontmatter.status === "approved" ? "open" : frontmatter.status;
	if (typeof title !== "string" || !title.trim()) throw new Error("title must be a non-empty string");
	if (!isBacklogStatus(status)) throw new Error(`status must be one of ${BACKLOG_STATUSES.join(", ")}`);
	if (!Array.isArray(repos) || repos.length === 0 || !repos.every((repo) => typeof repo === "string" && repo)) {
		throw new Error("repos must be a non-empty list of strings");
	}
	if (typeof created !== "string" || typeof updated !== "string") throw new Error("created and updated must be strings");
	if (createdInSession !== undefined && typeof createdInSession !== "string") {
		throw new Error("createdInSession must be a string");
	}
	if (assignedTo !== undefined && !isAssignee(assignedTo)) throw new Error("assignedTo must be a non-empty single line");
	if (rigor !== undefined && rigor !== "standard" && rigor !== "thorough") throw new Error("rigor must be standard or thorough");
	if (supervision !== undefined && supervision !== "supervised" && supervision !== "autonomous") throw new Error("invalid supervision");
	if (guidance !== undefined && typeof guidance !== "string") throw new Error("guidance must be a string");
	if (parent !== undefined && !isItemId(parent)) throw new Error("parent must be a backlog item ID");
	if (dependsOn !== undefined && !(Array.isArray(dependsOn) && dependsOn.every(isItemId))) {
		throw new Error("dependsOn must be a list of backlog item IDs");
	}
	const bakery = frontmatter.bakery !== undefined ? parseBakery(id, frontmatter.bakery) : undefined;
	const frozen = bakery?.policy;
	if (frozen && ((frozen.source === "override" ? frozen.mode : undefined) !== supervision ||
		(frozen.source === "default" && frozen.mode !== "supervised") ||
		(!(bakery?.branch && bakery.base) && !bakery?.deliveries?.length))) throw new Error("inconsistent bakery policy");
	if (bakery?.pullRequests?.length && assignedTo !== "bakery") throw new Error("PR owners must remain assigned to Bakery");
	return {
		id,
		title,
		status,
		repos,
		created,
		updated,
		...(createdInSession ? { createdInSession } : {}),
		...(assignedTo ? { assignedTo } : {}),
		...(rigor ? { rigor } : {}),
		...(supervision ? { supervision } : {}),
		...(parent ? { parent } : {}),
		...(dependsOn?.length ? { dependsOn } : {}),
		...(guidance ? { guidance } : {}),
		...(bakery ? { bakery } : {}),
		body,
	};
}
