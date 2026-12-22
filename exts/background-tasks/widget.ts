import { realpathSync } from "node:fs";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { BashJob } from "./bash/jobs.ts";
import type { SubagentCoordinator } from "./coordinator.ts";
import type { SubagentSnapshot } from "./subagents/manager.ts";
import {
	formatActivity, formatContextUsage, formatCost, formatDuration, formatElapsedTime, formatExpandedMetadata, formatModel, formatResultHeading, progressText, statusIcon,
} from "./subagents/status.ts";

const WIDGET_KEY = "subagents-live";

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

function waiting(run: SubagentSnapshot): boolean {
	return /^waiting for user (approval|input)\b/.test(run.phase);
}

function heading(run: SubagentSnapshot): string {
	return plain(formatResultHeading(run).slice(4));
}

function activity(run: SubagentSnapshot): string[] {
	const text = formatActivity(run);
	return text ? text.split("\n") : [];
}

function compact(run: SubagentSnapshot, width: number, cwd: string, theme: Theme, now: number, summary: boolean): string[] {
	const icon = waiting(run) ? "!" : statusIcon(run.status);
	const color = waiting(run) ? "warning" : "accent";
	const line = (text: string) => theme.fg(color, truncateToWidth(plain(text), width, "…"));
	const task = plain(run.task).replace(/\s+/g, " ").trim();
	const context = formatContextUsage(run);
	const details = `${formatElapsedTime(run, now)} · ${formatCost(run)}`;
	const model = `task ${run.taskNumber} · ${formatModel(run)}`;
	const directory = run.cwd === cwd ? "" : `cwd: ${run.cwd}`;
	if (summary) {
		return [line(`${icon} ${run.id} · ${details} · ${run.phase} · ${context} · ${model} — ${task}${directory ? ` · ${directory}` : ""}`)];
	}
	return [line(`${icon} ${run.id} · ${model} — ${task}`), line(`  ${details} · ${context} · ${run.phase}`),
		...(directory ? [theme.fg("dim", truncateToWidth(`  ${plain(directory)}`, width, "…"))] : [])];
}

function expanded(run: SubagentSnapshot, width: number, theme: Theme, preview: boolean): string[] {
	const recent = activity(run);
	const color = waiting(run) ? "warning" : "accent";
	const title = `${waiting(run) ? "! " : ""}${heading(run)}`;
	const task = preview ? truncateToWidth(plain(run.task).replace(/\s+/g, " ").trim(), width, "…") : run.task;
	let metadata = formatExpandedMetadata({ ...run, task });
	if (preview) metadata = metadata.replace(/\n- (Context|Lifetime cost):/g, " · $1:");
	const lines = wrapped(title, width).map((line) => theme.fg(color, line));
	if (preview && recent.length) {
		lines.push(theme.fg("dim", truncateToWidth(`Recent: ${plain(recent.at(-1)!)}`, width, "…")));
	}
	for (const field of metadata.split(/\r\n|\r|\n/)) {
		const text = field.startsWith("- ") ? `  ${field.slice(2)}` : `  ${field}`;
		const fieldColor = waiting(run) && field === `- Phase: ${run.phase}` ? "warning" : "text";
		lines.push(...wrapped(text, width).map((line) => theme.fg(fieldColor, line)));
	}
	if (!preview || recent.length > 1) {
		lines.push(theme.fg("dim", truncateToWidth("  Recent activity", width, "…")));
		for (const entry of (preview ? recent.slice(-4, -1) : recent.length ? recent : ["(none yet)"])) {
			lines.push(...wrapped(`  ${entry}`, width).map((line) => theme.fg("dim", line)));
		}
	}
	return lines;
}

function jobTiming(job: BashJob, now: number): string {
	const elapsed = formatDuration((job.endedAt ?? now) - job.startedAt);
	if (job.status !== "running") return `pending delivery · ${elapsed}`;
	return job.timeout ? `${elapsed} / ${formatDuration(job.timeout * 1_000)} timeout` : elapsed;
}

function compactJob(job: BashJob, output: string[], width: number, theme: Theme, now: number, summary: boolean): string[] {
	const icon = job.status === "running" ? "◐" : job.status === "completed" ? "✓" : "✗";
	const label = `${icon} bash ${plain(job.id)}`;
	const command = plain(job.command).replace(/\s+/g, " ").trim();
	const timing = jobTiming(job, now);
	const recent = output.at(-1)?.trim();
	const clip = (text: string) => truncateToWidth(text, width, "…");
	if (summary) return [theme.fg("accent", clip(`${label} · ${timing} — ${command}${recent ? ` · ${recent}` : ""}`))];
	return [theme.fg("accent", clip(`${label} — ${command}`)), theme.fg("dim", clip(`  ${timing} · ${recent ?? "(no output yet)"}`))];
}

function expandedTask(task: BackgroundTask, width: number, theme: Theme, now: number, preview: boolean): string[] {
	if ("run" in task) return expanded(task.run, width, theme, preview);
	const { job, output } = task;
	return [
		...(preview ? compactJob(job, output, width, theme, now, false) : [
			...wrapped(`bash (${job.id}) — ${job.status} · ${jobTiming(job, now)}`, width).map((line) => theme.fg("accent", line)),
			...wrapped(`  Command: ${job.command}`, width).map((line) => theme.fg("text", line)),
		]),
		...(!preview || output.length > 1 ? [theme.fg("dim", truncateToWidth("  Recent output", width, "…"))] : []),
		...(preview ? output.slice(-4, -1) : output.length ? output : ["(none yet)"])
			.flatMap((line) => wrapped(`  ${line}`, width).map((line) => theme.fg("dim", line))),
	];
}

function renderWidget(
	tasks: BackgroundTask[], width: number, height: number, cwd: string, theme: Theme, isExpanded: boolean,
): string[] {
	if (width < 1 || height < 1 || !tasks.length) return [];
	const budget = Math.max(1, Math.min(isExpanded ? 14 : 8, Math.floor(height * (isExpanded ? 0.4 : 0.3))));
	const header = budget >= 3 ? [theme.fg("dim", "─ Background tasks ".padEnd(width, "─").slice(0, width))] : [];
	const maxRows = budget - header.length;
	const needsUser = (task: BackgroundTask) => "run" in task && waiting(task.run);
	const ordered = tasks.slice().sort((a, b) => Number(needsUser(b)) - Number(needsUser(a)));
	const hint = (hidden: number) => {
		const full = hidden ? `${hidden} hidden · /jobs` : "/jobs · more details";
		const short = hidden ? `+${hidden} /jobs` : "/jobs";
		return theme.fg("dim", truncateToWidth(visibleWidth(full) <= width ? full : short, width, "…"));
	};
	const now = Date.now();
	const renderTask = (task: BackgroundTask, summary: boolean) => "run" in task
		? compact(task.run, width, cwd, theme, now, summary)
		: compactJob(task.job, task.output, width, theme, now, summary);
	if (isExpanded && maxRows > 1) {
		const [first, ...rest] = ordered;
		const details = expandedTask(first!, width, theme, now, true);
		if (details.length + rest.length <= maxRows) {
			return [...header, ...details, ...rest.flatMap((task) => renderTask(task, true))];
		}
		const visible = Math.max(0, maxRows - details.length - 1);
		return [
			...header, ...details.slice(0, maxRows - 1),
			...rest.slice(0, visible).flatMap((task) => renderTask(task, true)), hint(rest.length - visible),
		];
	}
	const totalRows = ordered.reduce((sum, task) => sum + ("run" in task && task.run.cwd !== cwd ? 3 : 2), 0);
	if (totalRows <= maxRows) return [...header, ...ordered.flatMap((task) => renderTask(task, false))];
	const visible = ordered.length <= maxRows ? ordered.length : maxRows - 1;
	const lines = ordered.slice(0, visible).flatMap((task) => renderTask(task, true));
	if (visible < ordered.length) lines.push(hint(ordered.length - visible));
	return [...header, ...lines];
}

export class BackgroundTaskWidget {
	private readonly cwd: string;
	private tasks: BackgroundTask[] = [];
	private expanded = false;
	private disposed = false;
	private pending = false;
	private requestWidgetRender?: () => void;
	private timer?: ReturnType<typeof setInterval>;
	private inspector?: { close(): void; refresh(): void };

	constructor(
		private readonly ctx: ExtensionContext,
		private readonly coordinator: Pick<SubagentCoordinator, "widgetTasks">,
	) {
		this.cwd = ctx.cwd;
		if (ctx.mode === "tui") {
			try { this.cwd = realpathSync(ctx.cwd); } catch { /* The session cwd can disappear. */ }
			this.update();
		}
	}

	update(): void {
		if (this.ctx.mode !== "tui" || this.disposed || this.pending) return;
		this.pending = true;
		queueMicrotask(() => {
			this.pending = false;
			if (this.disposed) return;
			const { runs, jobs } = this.coordinator.widgetTasks();
			this.tasks = runs.map((run) => ({ run }));
			for (const job of jobs) this.tasks.push({ job, output: latestOutput(job) });
			const startedAt = (task: BackgroundTask) => ("run" in task ? task.run : task.job).startedAt;
			this.tasks.sort((a, b) => startedAt(a) - startedAt(b));
			if (this.tasks.length === 0) {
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
									this.tasks, width, height, this.cwd, this.ctx.ui.theme, this.expanded,
								) };
							}
							return cache.lines;
						},
						invalidate,
					};
				}, { placement: "aboveEditor" });
				this.timer = setInterval(() => this.refresh(), 1_000);
				this.timer.unref();
			} else {
				this.requestWidgetRender();
			}
			this.inspector?.refresh();
		});
	}

	toggle(): void {
		if (this.ctx.mode !== "tui" || this.disposed) return;
		this.expanded = !this.expanded;
		this.requestWidgetRender?.();
	}

	private refresh(): void {
		if (this.tasks.some((task) => "job" in task && task.job.status === "running")) {
			this.update();
			return;
		}
		this.requestWidgetRender?.();
		this.inspector?.refresh();
	}

	private hide(): void {
		clearInterval(this.timer);
		this.timer = undefined;
		if (this.requestWidgetRender) {
			this.requestWidgetRender = undefined;
			this.ctx.ui.setWidget(WIDGET_KEY, undefined);
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.hide();
		this.inspector?.close();
		this.tasks = [];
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
							const progress = [progressText(runs), bash ? `${bash} bash` : ""].filter(Boolean).join(" · ");
							const now = Date.now();
							cache = {
								width, title: progress ? `Background tasks · ${progress}` : "No active background tasks",
								rows: this.tasks.flatMap((task, index) => [...(index ? [""] : []), ...expandedTask(task, width, theme, now, false)]),
							};
						}
						const { rows, title } = cache;
						page = Math.max(1, Math.floor(tui.terminal.rows * 0.55) - 2);
						offset = Math.max(0, Math.min(offset, rows.length - page));
						const range = rows.length > page ? ` · ${offset + 1}–${offset + page}/${rows.length}` : "";
						return [
							theme.fg("accent", truncateToWidth(title, width, "…")),
							...rows.slice(offset, offset + page),
							theme.fg("dim", truncateToWidth(`Esc close · ↑↓ / PgUp PgDn${range}`, width, "…")),
						];
					},
					handleInput: (data) => {
						if (keybindings.matches(data, "tui.select.cancel")) { done(); return; }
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
