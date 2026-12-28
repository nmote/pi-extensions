import type { FailureKind, SubagentSnapshot, SubagentStatus } from "./manager.ts";

export function isInterrupted(status: SubagentStatus, kind?: FailureKind): boolean {
	return status === "idle" && kind === "aborted";
}

export function needsRecovery(status: SubagentStatus, kind?: FailureKind): boolean {
	return status === "failed" || status === "cancelled" || isInterrupted(status, kind);
}

const STATUS_ORDER: SubagentStatus[] = ["starting", "running", "idle", "completed", "failed", "cancelled"];
const TERMINAL_STATUSES = new Set<SubagentStatus>(["idle", "completed", "failed", "cancelled"]);

export function formatDuration(milliseconds: number): string {
	const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h ${minutes % 60}m`;
}

export function progressText(results: SubagentSnapshot[]): string {
	const counts = new Map<SubagentStatus, number>();
	for (const result of results) counts.set(result.status, (counts.get(result.status) ?? 0) + 1);
	return STATUS_ORDER.filter((status) => counts.has(status))
		.map((status) => `${counts.get(status)} ${status}`)
		.join(" · ");
}

export function statusIcon(status: SubagentStatus): string {
	return {
		starting: "◐",
		running: "◐",
		idle: "✓",
		completed: "✓",
		failed: "✗",
		cancelled: "×",
	}[status];
}

export function formatElapsedTime(result: Pick<SubagentSnapshot, "startedAt" | "taskEndedAt" | "status" | "updatedAt">, now = Date.now()): string {
	const end = result.taskEndedAt ?? (TERMINAL_STATUSES.has(result.status) ? result.updatedAt : now);
	return formatDuration(end - result.startedAt);
}

export function formatCost(result: SubagentSnapshot): string {
	return `$${result.usage.cost.total.toFixed(3)}`;
}

function formatTokens(tokens: number): string {
	if (tokens < 1_000) return String(tokens);
	const divisor = tokens < 1_000_000 ? 1_000 : 1_000_000;
	return `${Number((tokens / divisor).toFixed(1))}${divisor === 1_000 ? "k" : "m"}`;
}

export function formatContextUsage(result: SubagentSnapshot): string {
	const usage = result.contextUsage;
	if (!usage) return "?";
	const percent = usage.percent === null ? "?" : usage.percent.toFixed(1);
	return `${percent}%/${formatTokens(usage.contextWindow)}`;
}

export function formatModel(result: SubagentSnapshot): string {
	return `${result.model ?? "default"}${result.thinkingLevel ? ` (${result.thinkingLevel})` : ""}`;
}

export function formatResultHeading(result: SubagentSnapshot): string {
	const status = result.status === "failed" && result.failureKind ? `failed (${result.failureKind}${result.recoverable ? "; recoverable" : ""})` : result.status;
	return `### ${result.id} — task ${result.taskNumber ?? 1} · ${status} · ${formatCost(result)}`;
}

export function formatExpandedMetadata(result: SubagentSnapshot): string {
	return [
		`- Task ${result.taskNumber ?? 1}: ${result.task}`,
		`- Phase: ${result.phase}`,
		`- Elapsed: ${formatElapsedTime(result)}`,
		`- Context: ${formatContextUsage(result)}`,
		`- Tokens: ${result.usage.totalTokens} this task / ${(result.totalUsage ?? result.usage).totalTokens} lifetime`,
		`- Task cost: ${formatCost(result)}`,
		`- Lifetime cost: $${(result.totalUsage ?? result.usage).cost.total.toFixed(3)}`,
		`- Model: ${formatModel(result)}`,
		`- Working directory: ${result.cwd}`,
		...(result.failureKind ? [`- Failure: ${result.failureKind}${result.recoverable ? "; continue explicitly after considering the error" : "; not recoverable"}`] : (result.status === "failed" && result.error ? [`- Failure: ${result.error}${result.recoverable ? "; continue explicitly after considering the error" : "; not recoverable"}`] : [])),
		...(result.previousFailure ? [`- Previous failure (${result.previousFailure.kind}): ${result.previousFailure.message}`] : []),
		...(result.sessionFile ? [`- Saved session: ${result.sessionFile}`] : []),
	].join("\n");
}

export function formatStatusList(results: SubagentSnapshot[]): string {
	if (!results.length) return "No subagents.";
	const active: string[] = [], available: string[] = [], inactive: string[] = [];
	for (const result of results) {
		const state = isInterrupted(result.status, result.failureKind) ? "interrupted" : result.status;
		const busy = state === "starting" || state === "running";
		const continuation = state === "idle" ? "continuable" : result.recoverable ? "recoverable" : undefined;
		const rows = busy ? active : continuation ? available : inactive;
		const label = busy ? state : `${state} · ${continuation ?? "cannot continue"}`;
		const summary = Array.from((result.error || result.task).replace(/\s+/g, " ").trim());
		const brief = summary.length > 120 ? `${summary.slice(0, 119).join("")}…` : summary.join("");
		rows.push(`${result.id} · task ${result.taskNumber} · ${label} · ${brief}`);
	}
	return [...active, ...available, ...inactive, "Use subagent_status({id}) for details."].join("\n");
}

export function formatRunStatus(result: SubagentSnapshot, now = Date.now()): string {
	return `${statusIcon(result.status)} ${result.id} · task ${result.taskNumber ?? 1} · ${formatModel(result)} · ${formatElapsedTime(result, now)} · ${formatCost(result)} · ${formatContextUsage(result)} · ${result.phase}${result.recoverable ? " · recoverable via subagent_continue" : ""}`;
}

export function formatActivity(result: SubagentSnapshot): string {
	return result.activity
		.map((entry) => `+${formatDuration(entry.at - result.startedAt)}  ${entry.message.replace(/\s+/g, " ").trim()}`)
		.join("\n");
}
