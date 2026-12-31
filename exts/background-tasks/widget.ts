import { realpathSync } from "node:fs";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	Key, matchesKey, replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { BashJob } from "./bash/jobs.ts";
import type { SubagentCoordinator } from "./coordinator.ts";
import type { SubagentSnapshot } from "./subagents/manager.ts";
import {
	formatActivity, formatContextUsage, formatCost, formatDuration, formatElapsedTime, formatExpandedMetadata, formatModel, formatResultHeading, progressText, statusIcon,
} from "./subagents/status.ts";

const WIDGET_KEY = "subagents-live";
export const JOBS_SHORTCUT = Key.alt("j");

type BackgroundTask = { run: SubagentSnapshot } | { job: BashJob; output: string[] };

function latestOutput(job: BashJob): string[] {
	const lines = stripTerminalSequences(job.output).split(/\r\n|\r|\n/).map(replaceControlCharacters);
	while (lines.length && !lines.at(-1)!.trim()) lines.pop();
	return lines.slice(-20);
}

function plain(text: string): string {
	return replaceControlCharacters(stripTerminalSequences(text));
}

function wrapped(text: string, width: number): string[] {
	return wrapTextWithAnsi(plain(text), width).map((line) => truncateToWidth(line, width, "…"));
}

function waiting(run: { phase: string }): boolean {
	return /^waiting for user (approval|input)\b/.test(run.phase);
}

function heading(run: SubagentSnapshot): string {
	return plain(formatResultHeading(run).slice(4));
}

function activity(run: SubagentSnapshot): string[] {
	const text = formatActivity(run);
	return text ? text.split("\n") : [];
}

type CompactTheme = { fg(color: "accent" | "warning" | "dim", text: string): string };
type CompactRun = Pick<SubagentSnapshot, "id" | "status" | "phase" | "startedAt" | "taskEndedAt" | "updatedAt" | "task" | "taskNumber" | "cwd"> & {
	model: string; context: string; cost: string;
};
type CompactJob = Omit<BashJob, "output" | "exitCode">;
export type CompactTask = { run: CompactRun } | { job: CompactJob; recent?: string };

function compactTasks(tasks: BackgroundTask[], cwd: string, limit?: number): CompactTask[] {
	const preview = (text: string) => plain(text).replace(/\s+/g, " ").trim().slice(0, limit);
	return tasks.map(task => {
		if ("job" in task) {
			const { id, command, timeout, startedAt, endedAt, status } = task.job;
			return { job: { id, command: preview(command), timeout, startedAt, endedAt, status }, recent: task.output.at(-1)?.trim().slice(0, limit) };
		}
		const { run } = task;
		const { id, status, phase, startedAt, taskEndedAt, updatedAt, taskNumber } = run;
		return { run: { id, status, phase: phase.slice(0, limit), startedAt, taskEndedAt, updatedAt, taskNumber,
			task: preview(run.task), cwd: run.cwd === cwd ? "" : run.cwd, model: formatModel(run),
			context: formatContextUsage(run), cost: formatCost(run) } };
	});
}

function compact(run: CompactRun, width: number, theme: CompactTheme, now: number, summary: boolean): string[] {
	const icon = waiting(run) ? "!" : statusIcon(run.status);
	const color = waiting(run) ? "warning" : "accent";
	const line = (text: string) => theme.fg(color, truncateToWidth(plain(text), width, "…"));
	const { task, context } = run;
	const details = `${formatElapsedTime(run, now)} · ${run.cost}`;
	const model = `task ${run.taskNumber} · ${run.model}`;
	const directory = run.cwd ? `cwd: ${run.cwd}` : "";
	if (summary) {
		return [line(`${icon} ${run.id} · ${details} · ${run.phase} · ${context} · ${model} — ${task}${directory ? ` · ${directory}` : ""}`)];
	}
	return [line(`${icon} ${run.id} · ${model} — ${task}`), line(`  ${details} · ${context} · ${run.phase}`),
		...(directory ? [theme.fg("dim", truncateToWidth(`  ${plain(directory)}`, width, "…"))] : [])];
}

function agentDetails(run: SubagentSnapshot, width: number, theme: Theme): string[] {
	const recent = activity(run);
	const color = waiting(run) ? "warning" : "accent";
	const title = `${waiting(run) ? "! " : ""}${heading(run)}`;
	const lines = wrapped(title, width).map((line) => theme.fg(color, line));
	for (const field of formatExpandedMetadata(run).split(/\r\n|\r|\n/)) {
		const text = field.startsWith("- ") ? `  ${field.slice(2)}` : `  ${field}`;
		const fieldColor = waiting(run) && field === `- Phase: ${run.phase}` ? "warning" : "text";
		lines.push(...wrapped(text, width).map((line) => theme.fg(fieldColor, line)));
	}
	lines.push(theme.fg("dim", truncateToWidth("  Recent activity", width, "…")));
	for (const entry of recent.length ? recent : ["(none yet)"]) {
		lines.push(...wrapped(`  ${entry}`, width).map((line) => theme.fg("dim", line)));
	}
	return lines;
}

function jobTiming(job: CompactJob, now: number): string {
	const elapsed = formatDuration((job.endedAt ?? now) - job.startedAt);
	if (job.status !== "running") return `pending delivery · ${elapsed}`;
	return job.timeout ? `${elapsed} / ${formatDuration(job.timeout * 1_000)} timeout` : `${elapsed} / no timeout`;
}

function compactJob(job: CompactJob, recent: string | undefined, width: number, theme: CompactTheme, now: number, summary: boolean): string[] {
	const icon = job.status === "running" ? "◐" : job.status === "completed" ? "✓" : "✗";
	const label = `${icon} bash ${plain(job.id)}`;
	const { command } = job;
	const timing = jobTiming(job, now);
	const clip = (text: string) => truncateToWidth(text, width, "…");
	if (summary) return [theme.fg("accent", clip(`${label} · ${timing} — ${command}${recent ? ` · ${recent}` : ""}`))];
	return [theme.fg("accent", clip(`${label} — ${command}`)), theme.fg("dim", clip(`  ${timing} · ${recent ?? "(no output yet)"}`))];
}

function taskDetails(task: BackgroundTask, width: number, theme: Theme, now: number): string[] {
	if ("run" in task) return agentDetails(task.run, width, theme);
	const { job, output } = task;
	return [
		...wrapped(`bash (${job.id}) — ${job.status} · ${jobTiming(job, now)}`, width).map((line) => theme.fg("accent", line)),
		...wrapped(`  Command: ${job.command}`, width).map((line) => theme.fg("text", line)),
		theme.fg("dim", truncateToWidth("  Recent output", width, "…")),
		...(output.length ? output : ["(none yet)"])
			.flatMap((line) => wrapped(`  ${line}`, width).map((line) => theme.fg("dim", line))),
	];
}

export function renderWidget(
	tasks: CompactTask[], width: number, height: number, theme: CompactTheme,
	{ available = height, jobsHint = true, bakeryWaits = [] }: { available?: number; jobsHint?: boolean; bakeryWaits?: string[] } = {},
): string[] {
	if (width < 1 || height < 1 || available < 1 || (!tasks.length && !bakeryWaits.length)) return [];
	const budget = Math.min(available, Math.max(1, Math.min(8, Math.floor(height * 0.3))));
	const header = budget >= 3 ? [theme.fg("dim", "─ Background tasks ".padEnd(width, "─").slice(0, width))] : [];
	const maxRows = budget - header.length;
	const needsUser = (task: CompactTask) => "run" in task && waiting(task.run);
	const ordered = [...tasks.slice().sort((a, b) => Number(needsUser(b)) - Number(needsUser(a))), ...bakeryWaits];
	const hint = (hidden: number) => {
		if (!jobsHint) return theme.fg("dim", truncateToWidth(`${hidden} hidden`, width, "…"));
		const full = `${hidden} hidden · /jobs`;
		const short = `+${hidden} /jobs`;
		return theme.fg("dim", truncateToWidth(visibleWidth(full) <= width ? full : short, width, "…"));
	};
	const now = Date.now();
	const renderTask = (task: CompactTask | string, summary: boolean) => {
		if (typeof task === "string") return [theme.fg("accent", truncateToWidth(plain(task), width, "…"))];
		return "run" in task ? compact(task.run, width, theme, now, summary)
			: compactJob(task.job, task.recent, width, theme, now, summary);
	};
	const totalRows = tasks.reduce((sum, task) => sum + ("run" in task && task.run.cwd ? 3 : 2), bakeryWaits.length);
	if (totalRows <= maxRows) return [...header, ...ordered.flatMap((task) => renderTask(task, false))];
	const visible = ordered.length <= maxRows ? ordered.length : maxRows - 1;
	const lines = ordered.slice(0, visible).flatMap((task) => renderTask(task, true));
	if (visible < ordered.length) lines.push(hint(ordered.length - visible));
	return [...header, ...lines];
}

export class BackgroundTaskWidget {
	private readonly cwd: string;
	private tasks: BackgroundTask[] = [];
	private bakeryWaits: string[] = [];
	private disposed = false;
	private pending = false;
	private requestWidgetRender?: () => void;
	private timer?: ReturnType<typeof setInterval>;
	private inspector?: { close(): void; refresh(): void };

	constructor(
		private readonly ctx: ExtensionContext,
		private readonly coordinator: Pick<SubagentCoordinator, "widgetTasks">,
		private readonly publish?: (tasks: CompactTask[]) => void,
	) {
		this.cwd = ctx.cwd;
		if (ctx.mode === "tui" || publish) {
			try { this.cwd = realpathSync(ctx.cwd); } catch { /* The session cwd can disappear. */ }
			this.update();
		}
	}

	setBakeryWaits(lines: string[]): void {
		if (this.disposed || this.ctx.mode !== "tui") return;
		this.bakeryWaits = lines;
		this.update();
	}

	update(): void {
		if ((!this.publish && this.ctx.mode !== "tui") || this.disposed || this.pending) return;
		this.pending = true;
		queueMicrotask(() => {
			this.pending = false;
			if (this.disposed) return;
			const { runs, jobs } = this.coordinator.widgetTasks();
			this.tasks = runs.map((run) => ({ run }));
			for (const job of jobs) this.tasks.push({ job, output: latestOutput(job) });
			const startedAt = (task: BackgroundTask) => ("run" in task ? task.run : task.job).startedAt;
			this.tasks.sort((a, b) => startedAt(a) - startedAt(b));
			if (this.tasks.length) this.startTimer();
			else this.stopTimer();
			if (this.publish) {
				this.publish(compactTasks(this.tasks, this.cwd, 512));
				return;
			}
			if (!this.tasks.length && !this.bakeryWaits.length) {
				this.hide();
			} else if (!this.requestWidgetRender) {
				this.ctx.ui.setWidget(WIDGET_KEY, (tui) => {
					let cache: { width: number; height: number; lines: string[] } | undefined;
					const invalidate = () => { cache = undefined; };
					this.requestWidgetRender = () => { invalidate(); tui.requestRender(); };
					return {
						render: (width) => {
							if (this.inspector) return [];
							const height = tui.terminal.rows;
							if (!cache || cache.width !== width || cache.height !== height) {
								cache = { width, height, lines: renderWidget(
									compactTasks(this.tasks, this.cwd), width, height, this.ctx.ui.theme, { bakeryWaits: this.bakeryWaits },
								) };
							}
							return cache.lines;
						},
						invalidate,
					};
				}, { placement: "aboveEditor" });
			} else {
				this.requestWidgetRender();
			}
			this.inspector?.refresh();
		});
	}

	private startTimer(): void {
		this.timer ??= setInterval(() => this.refresh(), 1_000);
		this.timer.unref();
	}

	private refresh(): void {
		if (this.publish || this.tasks.some((task) => "job" in task && task.job.status === "running")) {
			this.update();
			return;
		}
		this.requestWidgetRender?.();
		this.inspector?.refresh();
	}

	private stopTimer(): void {
		clearInterval(this.timer);
		this.timer = undefined;
	}

	private hide(): void {
		if (this.requestWidgetRender) {
			this.requestWidgetRender = undefined;
			this.ctx.ui.setWidget(WIDGET_KEY, undefined);
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.stopTimer();
		this.hide();
		this.inspector?.close();
		if (this.tasks.length) this.publish?.([]);
		this.tasks = [];
		this.bakeryWaits = [];
	}

	async inspect(): Promise<void> {
		if (this.ctx.mode !== "tui" || this.disposed || this.inspector) return;
		this.update();
		// Pi stacks inline dialogs, so newly arriving approvals take focus and stay visible.
		try {
			await this.ctx.ui.custom<void>((tui, _theme, keybindings, done) => {
				let offset = 0;
				let page = 1;
				let cache: { width: number; title: string; rows: string[] } | undefined;
				const invalidate = () => { cache = undefined; };
				this.inspector = { close: () => done(), refresh: () => { invalidate(); tui.requestRender(); } };
				this.requestWidgetRender?.();
				return {
					render: (width) => {
						if (width < 1) return [];
						const theme = this.ctx.ui.theme;
						if (!cache || cache.width !== width) {
							const runs = this.tasks.flatMap((task) => "run" in task ? [task.run] : []);
							const bash = this.tasks.length - runs.length;
							const bakery = this.bakeryWaits.length;
							const progress = [progressText(runs), bash ? `${bash} bash` : "", bakery ? `${bakery} Bakery` : ""].filter(Boolean).join(" · ");
							const now = Date.now();
							cache = {
								width, title: progress ? `Background tasks · ${progress}` : "No active background tasks",
								rows: [
									...this.bakeryWaits.flatMap(wait => wrapped(wait, width).map(line => theme.fg("accent", line))),
									...this.tasks.flatMap((task, index) => [...(index || bakery ? [""] : []), ...taskDetails(task, width, theme, now)]),
								],
							};
						}
						const { rows, title } = cache;
						page = Math.max(1, Math.floor(tui.terminal.rows * 0.55) - 2);
						offset = Math.max(0, Math.min(offset, rows.length - page));
						const range = rows.length > page ? ` · ${offset + 1}–${offset + page}/${rows.length}` : "";
						return [
							theme.fg("accent", truncateToWidth(title, width, "…")),
							...rows.slice(offset, offset + page),
							theme.fg("dim", truncateToWidth(`Esc/Alt+J close · ↑↓ / PgUp PgDn${range}`, width, "…")),
						];
					},
					handleInput: (data) => {
						if (matchesKey(data, JOBS_SHORTCUT) || keybindings.matches(data, "tui.select.cancel")) { done(); return; }
						if (keybindings.matches(data, "tui.select.up")) offset--;
						else if (keybindings.matches(data, "tui.select.down")) offset++;
						else if (keybindings.matches(data, "tui.select.pageUp")) offset -= page;
						else if (keybindings.matches(data, "tui.select.pageDown")) offset += page;
						else return;
						tui.requestRender();
					},
					invalidate,
				};
			});
		} finally {
			this.inspector = undefined;
			this.requestWidgetRender?.();
		}
	}
}
