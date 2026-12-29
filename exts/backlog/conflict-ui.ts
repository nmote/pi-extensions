import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { SUBAGENT_RUN_ID_ENV, SUBAGENT_TOKEN_ENV } from "../shared/subagent-protocol.ts";
import type { Alternative, Conflict, SyncReport, Version } from "./history.ts";

export interface ConflictStore {
	load(): Promise<{ conflicts?: Conflict[] }>;
	resolve(conflict: Conflict, option: Alternative): Promise<SyncReport>;
}

export interface ConflictCommandHooks {
	onReport?: (report: SyncReport, ctx: ExtensionCommandContext) => void | Promise<void>;
	onDefer?: (conflict: Conflict, ctx: ExtensionCommandContext) => void | Promise<void>;
}

export interface ConflictChoice {
	label: string;
	option?: Alternative;
	defer?: boolean;
}

const KEEP_LOCAL = "Keep local";
const ACCEPT_INCOMING = "Accept incoming";
const DEFER = "Defer";

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
			.map(([key, entry]) => [key, canonical(entry)]));
	}
	return value;
}

/** A stable identity for session-only warning dismissal, including all alternatives. */
export function conflictKey(conflict: Conflict): string {
	return JSON.stringify(canonical(conflict));
}

/** Escape controls without making ordinary frontmatter and body text unreadable. */
export function escapeDiffText(text: string): string {
	let result = "";
	for (const character of text) {
		const code = character.codePointAt(0)!;
		if (character === "\\") result += "\\\\";
		else if (character === "\t") result += "\\t";
		else if (character === "\r") result += "\\r";
		else if (character === "\n") result += "\\n";
		else if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || (code >= 0x200b && code <= 0x200f) ||
			code === 0x2028 || code === 0x2029 || (code >= 0x202a && code <= 0x202e) ||
			(code >= 0x2060 && code <= 0x2069) || code === 0xfeff) {
			result += `\\u${code.toString(16).padStart(4, "0")}`;
		} else result += character;
	}
	return result;
}

function ids(values: readonly string[]): string {
	return values.length ? values.map(value => escapeDiffText(value)).join(", ") : "(none)";
}

function unique(values: Iterable<string>): string[] {
	return [...new Set(values)];
}

function contentLines(version: Version | undefined): string[] {
	if (version === undefined) return ["<not included>"];
	if (version.content === null) return ["<deleted>"];
	return version.content.split("\n").map(escapeDiffText);
}

function diff(before: Version | undefined, after: Version | undefined): string[] {
	const oldLines = contentLines(before);
	const newLines = contentLines(after);
	let prefix = 0;
	while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
	let suffix = 0;
	while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix &&
		oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix++;
	const oldMiddle = oldLines.slice(prefix, oldLines.length - suffix);
	const newMiddle = newLines.slice(prefix, newLines.length - suffix);
	return [
		...oldLines.slice(0, prefix).map(line => `  ${line}`),
		...oldMiddle.map(line => `- ${line}`),
		...newMiddle.map(line => `+ ${line}`),
		...newLines.slice(newLines.length - suffix).map(line => `  ${line}`),
	];
}

function optionName(index: number): string {
	return index === 0 ? "Keep local (default)" : index === 1 ? "Accept incoming" : `Accept incoming alternative ${index + 1}`;
}

function optionSummary(option: Alternative): string {
	return `accepted: ${ids(option.accepted)}`;
}

/** Format every value and tombstone; incoming alternatives are diffed against the local default. */
export function formatConflict(conflict: Conflict): string {
	const affected = unique([
		...conflict.ids,
		...conflict.options.flatMap(option => Object.keys(option.values)),
	]);
	const lines = [
		`Backlog conflict affecting ${ids(affected)}`,
		`Reviewed transactions: ${ids(conflict.reviewed)}`,
	];
	if (!conflict.options.length) lines.push("No alternatives are available; sync and retry.");
	conflict.options.forEach((option, index) => {
		lines.push("", `Alternative ${index + 1}: ${optionName(index)}`, optionSummary(option));
		const rejected = conflict.reviewed.filter(id => !option.accepted.includes(id));
		lines.push(`Reviewed transactions not accepted: ${ids(rejected)}`);
		for (const id of affected) {
			const version = option.values[id];
			lines.push(`${escapeDiffText(id)} [heads: ${ids(version?.heads ?? [])}]`);
			if (index === 0) lines.push(...contentLines(version).map(line => `  ${line}`));
			else lines.push(...diff(conflict.options[0]?.values[id], version));
		}
	});
	return lines.join("\n");
}

export function conflictChoices(conflict: Conflict): ConflictChoice[] {
	const choices: ConflictChoice[] = [];
	conflict.options.forEach((option, index) => {
		if (index === 0) choices.push({ label: KEEP_LOCAL, option });
		else if (index === 1) choices.push({ label: ACCEPT_INCOMING, option });
		else choices.push({ label: `${ACCEPT_INCOMING} alternative ${index + 1} (${optionSummary(option)})`, option });
	});
	choices.push({ label: DEFER, defer: true });
	return choices;
}

export function formatConflictWarning(conflicts: readonly Conflict[]): string {
	const affected = unique(conflicts.flatMap(conflict => [
		...conflict.ids,
		...conflict.options.flatMap(option => Object.keys(option.values)),
	]));
	return `Backlog ${conflicts.length === 1 ? "conflict" : "conflicts"} affecting ${ids(affected)}. ` +
		"Run /backlog-conflicts to review every alternative; Defer dismisses the warning for this session without changing data.";
}

export function formatSyncSummary(report: SyncReport): string {
	const warnings = report.warnings.length;
	const conflicts = report.conflicts.length;
	return `Backlog sync: ${warnings} warning${warnings === 1 ? "" : "s"}, ${conflicts} conflict${conflicts === 1 ? "" : "s"}.`;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function notify(ctx: ExtensionCommandContext, text: string, level: "info" | "warning" | "error"): void {
	if (ctx.hasUI) ctx.ui.notify(text, level);
	else console.error(text);
}

function restriction(ctx: ExtensionCommandContext): string | undefined {
	if (process.env.BAKERY_ID !== undefined) return "Workers cannot resolve backlog conflicts; ask the human Pi session to run /backlog-conflicts.";
	if (process.env[SUBAGENT_TOKEN_ENV] || process.env[SUBAGENT_RUN_ID_ENV]) {
		return "Subagents cannot resolve backlog conflicts; ask the human Pi session to run /backlog-conflicts.";
	}
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		return "Resolving backlog conflicts requires the TUI; run /backlog-conflicts in an interactive Pi session.";
	}
	return undefined;
}

async function pickConflict(ctx: ExtensionCommandContext, conflicts: Conflict[]): Promise<Conflict | undefined> {
	if (conflicts.length === 1) return conflicts[0];
	const labels = conflicts.map((conflict, index) =>
		`${index + 1}. ${ids(conflict.ids)} (${conflict.reviewed.length} reviewed transactions)`);
	const selected = await ctx.ui.select("Select a backlog conflict to review", labels);
	const index = labels.indexOf(selected ?? "");
	return index < 0 ? undefined : conflicts[index];
}

/** The store rechecks the complete reviewed alternative under its writer lock in resolve(). */
export async function handleConflicts(
	args: string,
	ctx: ExtensionCommandContext,
	store: ConflictStore,
	hooks: ConflictCommandHooks = {},
): Promise<void> {
	const denied = restriction(ctx);
	if (denied) {
		notify(ctx, denied, "error");
		return;
	}
	if (args.trim()) {
		notify(ctx, "Usage: /backlog-conflicts (no arguments; choose an alternative in the UI)", "error");
		return;
	}
	let conflicts: Conflict[];
	try {
		conflicts = (await store.load()).conflicts ?? [];
	} catch (error) {
		notify(ctx, `Could not load backlog conflicts: ${message(error)}`, "error");
		return;
	}
	if (!conflicts.length) {
		notify(ctx, "No backlog conflicts.", "info");
		return;
	}
	const conflict = await pickConflict(ctx, conflicts);
	if (!conflict) return;
	const choices = conflictChoices(conflict);
	if (!choices.some(choice => choice.option)) {
		notify(ctx, "This conflict has no valid alternatives; run /backlog-sync and retry.", "error");
		return;
	}
	const selected = await ctx.ui.select(formatConflict(conflict), choices.map(choice => choice.label), { blockedKind: "permission" });
	const choice = choices.find(candidate => candidate.label === selected);
	if (!choice) return;
	if (choice.defer) {
		await hooks.onDefer?.(conflict, ctx);
		notify(ctx, "Conflict deferred for this session; no data changed.", "info");
		return;
	}
	if (!choice.option) return;
	let report: SyncReport;
	try {
		// Do not hold a store transaction open while the human is choosing.
		report = await store.resolve(conflict, choice.option);
	} catch (error) {
		notify(ctx, `Conflict was not resolved: ${message(error)}`, "error");
		return;
	}
	await hooks.onReport?.(report, ctx);
}

export function registerConflictCommand(pi: ExtensionAPI, store: ConflictStore, hooks: ConflictCommandHooks = {}): void {
	pi.registerCommand("backlog-conflicts", {
		description: "Review and resolve backlog conflicts in a human UI (no arguments)",
		handler: (args, ctx) => handleConflicts(args, ctx, store, hooks),
	});
}
