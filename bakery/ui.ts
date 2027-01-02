import { spawn } from "node:child_process";
import {
	Editor, matchesKey, ProcessTerminal, TuiAltScreen, truncateToWidth, wrapTextWithAnsi,
	type Component, type Focusable, type TUI,
} from "@earendil-works/pi-tui";
import { renderWidget } from "../exts/background-tasks/widget.ts";
import { age, type Display, type DisplayRow, type Frame, plain, type PRSelection, tabs, type WorkerAction, type WorkerTarget } from "./display.ts";
import type { Delivery } from "./policy.ts";
import type { PRAction } from "./prs.ts";
import type { Detail } from "./views.ts";
import type { Client } from "./client.ts";

const taskDetailHeight = 15;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const accent = (s: string) => `\x1b[1;36m${s}\x1b[0m`;
const warning = (s: string) => `\x1b[1;33m${s}\x1b[0m`;
const muted = (s: string) => `\x1b[2m${s}\x1b[0m`;
const paneHelp = {
	Tasks: [
		"h / Left   Collapse or select parent",
		"l / Right   Expand branch",
		"Enter   Toggle branch",
		"Space   Pause or resume subtree",
		"r   Retry failed task",
		"e   Edit evaluator guidance",
	],
	Inbox: ["a / Enter   Answer question", "e   Edit evaluator guidance"],
	Workers: ["x   Interrupt active run", "r   Retry latest failed run with pending error"],
	PRs: ["r   Reload from GitHub", "o   Open selected PR in browser"],
};

const taskTheme = {
	fg: (color: "accent" | "warning" | "dim", text: string) => ({ accent, warning, dim: muted })[color](plain(text)),
};
const editorTheme = { borderColor: accent, selectList: {
	selectedPrefix: accent, selectedText: accent, description: muted, scrollInfo: muted, noMatch: muted,
} };

const failure = (s: string) => `\x1b[1;31m${s}\x1b[0m`;
const success = (s: string) => `\x1b[1;32m${s}\x1b[0m`;

const taskBadges = {
	open: "○ OPEN",
	in_progress: warning("◐ WIP "),
	in_review: accent("◉ REV "),
	done: success("✓ DONE"),
	dropped: muted("× DROP"),
};

function renderDetail(entry: Detail, width: number, wrapExplanation = false): string[] {
	const wrap = (text: string, indent = 0) => text.split("\n").flatMap(line => wrapTextWithAnsi(plain(line), width - indent));
	if (typeof entry === "string") return wrap(entry);
	if (entry.kind === "inbox") {
		width = Math.min(width, 110);
		const lines = wrap(entry.text);
		return entry.tone ? lines.map({ accent, warning, muted, bold }[entry.tone]) : lines;
	}
	if (entry.kind === "field") {
		const style = entry.tone ? { accent, warning, failure, success }[entry.tone] : (s: string) => s;
		const indent = width < 18 ? 0 : 10;
		const label = indent ? muted(entry.label.padEnd(indent)) : "";
		const value = plain(entry.text);
		if (wrapExplanation && (entry.label === "Error" || entry.label === "Blocked" || entry.label === "Policy")) {
			const [first, second] = wrapTextWithAnsi(value, width - indent);
			// Leave the remainder intact for frame's width-aware ellipsis.
			if (second !== undefined) return [label + style(first), " ".repeat(indent) + style(value.slice(first.length).trimStart())];
		}
		return [label + style(value)];
	}
	if (entry.kind !== "tool") {
		const lines = wrap(entry.text);
		if (entry.kind === "marker") return ["", ...lines.map(muted)];
		if (entry.kind === "bakery") lines.unshift(accent("Bakery"));
		if (entry.kind === "error") lines.unshift(failure("✗ Error"));
		return ["", ...lines];
	}
	const status = entry.status === "error" ? failure("✗ Error") : entry.status === "success" ? success("✓") : warning("→");
	const lines = ["", ...wrapTextWithAnsi(`${status} ${accent(plain(entry.name))}`, width)];
	if (entry.args) lines.push(...wrap(entry.args, 2).map(line => `  ${line}`));
	if (entry.text) lines.push(...wrap(entry.text, 4).map(line => muted(`  │ ${line}`)));
	return lines;
}

interface Draft {
	editor: Editor;
	initial: string;
	id: string;
	context: Detail[];
	pendingContext?: { key: string; version?: number };
	guidance?: boolean;
	save(text: string): Promise<unknown>;
}

export class Dashboard implements Component, Focusable {
	focused = false;
	readonly capturesViewportInput = true;
	private tab = 0;
	private selections: (string | undefined)[] = [];
	private expanded = new Set<string>();
	private rows: DisplayRow[] = [];
	private view!: Frame;
	private selectedPR?: PRSelection;
	private offset = 0;
	private positions = new Map<string, { anchor?: number; offset: number }>();
	private page = 1;
	private helpOffset?: number;
	private draft?: Draft;
	private policyPrompt?: { repo: string; choice?: Delivery };
	private policyVisible = false;
	private deferred = new Set<string>();
	private dismissedWarning = "";
	private confirm?:
		| { action: "Quit" | "Pause all" | "Resume all" }
		| { action: "Discard reply" | "Discard guidance"; id: string }
		| { action: "Pause" | "Resume"; id: string; expected: string | null }
		| (WorkerTarget & { action: WorkerAction });
	private busy = false;
	private message = "";

	private prPrompt?: { target: PRSelection; action: PRAction; lines: string[]; offset: number; visible: boolean };

	constructor(private app: Display, private tui: TUI, private quit: () => void, private stopping = () => false) {}

	tick() {
		if (tabs[this.tab] === "PRs" || this.view?.active.length) this.tui.requestRender();
	}

	invalidate() { this.draft?.editor.invalidate(); }

	private get index() {
		return Math.max(0, this.rows.findIndex(row => row.key === this.selections[this.tab]));
	}

	private edit(row: DisplayRow, guidance: boolean) {
		const { id, question } = row;
		const editor = new Editor(this.tui, editorTheme);
		editor.disableSubmit = true;
		const selected = this.view.selected;
		const ready = selected?.key === row.key && this.view.rows.find(r => r.key === row.key)?.question?.version === question?.version;
		const context = ready ? [...selected.detail] : [row.label];
		const pendingContext = ready ? undefined : { key: row.key, version: question?.version };
		if (guidance) return this.app.command({ kind: "guidance", id }).then(sources => {
			if (!sources) throw new Error("Missing guidance");
			for (const source of sources.slice(0, -1)) {
				if (source.text) context.push("", `Inherited from #${source.id}`, source.text);
			}
			const text = sources.at(-1)!.text;
			if (text.split(/\r?\n|\t/).some(line => line !== plain(line))) throw new Error("Unsafe control characters in guidance");
			editor.setText(text);
			this.draft = { editor, initial: editor.getExpandedText(), id, context, pendingContext, guidance: true,
				save: value => this.app.command({ kind: "save", sources, text: value.trim() ? value : "" }) };
			this.offset = Infinity;
		});
		if (!question) return;
		this.draft = { editor, initial: "", id, context, pendingContext, save: text => this.app.command({ kind: "reply", id, ...question, text }) };
		this.offset = Infinity;
	}

	private closeDraft() {
		this.draft = undefined;
		this.offset = 0;
	}

	private editInput({ editor, initial, id, save, guidance }: Draft, data: string) {
		if (matchesKey(data, "ctrl+s")) {
			const text = editor.getExpandedText();
			if (!guidance && !text.trim()) throw new Error("Enter a reply first");
			return save(text).then(() => {
				this.message = !guidance ? "Reply sent." : tabs[this.tab] === "Inbox" ? "Guidance saved. Reply separately." : "Guidance saved.";
				this.closeDraft();
			});
		} else if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) {
			const paste = data.slice(6, -6).replace(/\r\n?/g, "\n");
			editor.insertTextAtCursor(paste.split("\n").map(plain).join("\n"));
			return;
		} else if (!matchesKey(data, "escape")) {
			editor.handleInput(matchesKey(data, "enter") ? "\n" : data);
			return;
		}
		if (editor.getExpandedText() === initial) this.closeDraft();
		else this.confirm = { action: guidance ? "Discard guidance" : "Discard reply", id };
	}

	private scroll(lines: number) {
		if (!this.draft && tabs[this.tab] === "Tasks") {
			const index = Math.max(0, Math.min(this.rows.length - 1, this.index + lines));
			this.selections[this.tab] = this.rows[index]?.key;
			return;
		}
		this.offset = Math.max(0, this.offset + lines);
		const row = this.rows[this.index];
		if (tabs[this.tab] === "Workers" && row) this.positions.set(row.key, { offset: this.offset });
	}

	// Anchor to an entry so trimming older activity doesn't move the viewport.
	private workerOffset(history: string, discarded: number, detail: Detail[], chunks: string[][], max: number) {
		const position = this.positions.get(history);
		if (!position) return max;
		let { offset, anchor } = position;
		if (anchor !== undefined) {
			const index = anchor - discarded + 1; // The title precedes the activity.
			if (index < 1 || index >= detail.length) offset = 0;
			else for (let i = 0; i < index; i++) offset += chunks[i].length;
		}
		if (offset >= max) this.positions.delete(history);
		else {
			let line = offset, i = 0;
			while (line >= chunks[i].length) line -= chunks[i++].length;
			const entry = detail[i];
			this.positions.set(history, typeof entry === "string" || entry.kind === "field" || entry.kind === "inbox" ? { offset } : { anchor: discarded + i - 1, offset: line });
		}
		return Math.min(offset, max);
	}

	private workerAction(action: WorkerAction, row: DisplayRow["worker"]) {
		if (!row) this.message = `Cannot ${action.toLowerCase()}: no worker selected.`;
		else if (action === "Interrupt" && !row.active) this.message = `Cannot interrupt #${row.id}: selected run is not active.`;
		else if (action === "Retry" && row.error === undefined) this.message = `Cannot retry #${row.id}: no pending error.`;
		else if (action === "Retry" && !row.latest) this.message = `Cannot retry #${row.id}: selected run is not the latest failed run.`;
		else this.confirm = { action, ...row };
	}

	async handleInput(data: string) {
		if (matchesKey(data, "ctrl+c")) return this.quit();
		if (this.busy || this.stopping() || !this.view) return;
		const help = matchesKey(data, "?") || matchesKey(data, "shift+/");
		if (this.helpOffset !== undefined) {
			if (help || matchesKey(data, "escape")) this.helpOffset = undefined;
			else if (matchesKey(data, "j") || matchesKey(data, "down")) this.helpOffset++;
			else if (matchesKey(data, "k") || matchesKey(data, "up")) this.helpOffset--;
			this.tui.requestRender();
			return;
		}
		if (help && !this.draft && !this.confirm && !this.policyPrompt && !this.prPrompt) {
			this.helpOffset = 0;
			this.tui.requestRender();
			return;
		}
		this.message = "";
		this.busy = true;
		try {
			if (this.prPrompt) {
				const prompt = this.prPrompt;
				if (matchesKey(data, "n") || matchesKey(data, "escape")) this.prPrompt = undefined;
				else if (matchesKey(data, "j") || matchesKey(data, "down")) prompt.offset++;
				else if (matchesKey(data, "k") || matchesKey(data, "up")) prompt.offset--;
				else if (prompt.visible && matchesKey(data, "y")) {
					this.prPrompt = undefined;
					await this.app.command({ kind: "confirm", scope: prompt.target.scope, action: prompt.action });
					this.message = prompt.action === "accept" ? "Destination accepted." : "Permission updated.";
				}
				return;
			}
			const notice = this.view.warning;
			if (!this.draft && !this.confirm && !this.policyPrompt && notice && this.dismissedWarning !== notice.key && matchesKey(data, "d")) {
				this.dismissedWarning = notice.key;
				return;
			}
			if (this.confirm) {
				const prompt = this.confirm;
				if (matchesKey(data, "y")) {
					this.confirm = undefined;
					switch (prompt.action) {
						case "Quit": return this.quit();
						case "Discard reply": case "Discard guidance": return this.closeDraft();
						case "Pause all": case "Resume all":
							await this.app.command({ kind: "pauseAll", paused: prompt.action === "Pause all" });
							break;
						case "Pause": case "Resume":
							await this.app.command({ kind: "pause", id: prompt.id, expected: prompt.expected });
							break;
						case "Interrupt": case "Retry": await this.app.command({ kind: "worker", action: prompt.action, target: prompt });
					}
				} else if (matchesKey(data, "n") || matchesKey(data, "escape")) this.confirm = undefined;
			} else if (this.policyPrompt) {
				const prompt = this.policyPrompt;
				if (matchesKey(data, "q")) this.confirm = { action: "Quit" };
				else if (matchesKey(data, "escape")) {
					this.deferred.add(prompt.repo);
					this.policyPrompt = undefined;
				} else if (this.policyVisible && this.view.missingPolicies.has(prompt.repo)) {
					if (matchesKey(data, "1")) prompt.choice = "local";
					else if (matchesKey(data, "2")) prompt.choice = "pr";
					else if (matchesKey(data, "enter") && prompt.choice) {
						await this.app.command({ kind: "policy", repo: prompt.repo, choice: prompt.choice });
						this.message = `Saved ${prompt.choice} policy for ${prompt.repo}`;
						this.deferred.add(prompt.repo);
						this.policyPrompt = undefined;
					}
				}
			} else if (matchesKey(data, "ctrl+d")) {
				this.scroll(Math.ceil(this.page / 2));
			} else if (matchesKey(data, "ctrl+u")) {
				this.scroll(-Math.ceil(this.page / 2));
			} else if (matchesKey(data, "pageDown")) {
				this.scroll(this.page);
			} else if (matchesKey(data, "pageUp")) {
				this.scroll(-this.page);
			} else if (this.draft) {
				const saving = this.editInput(this.draft, data);
				if (saving) await saving;
			} else if (matchesKey(data, "shift+p")) {
				this.confirm = { action: this.view.globalPaused ? "Resume all" : "Pause all" };
			} else if (matchesKey(data, "q")) {
				this.confirm = { action: "Quit" };
			} else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
				this.tab = (this.tab + (matchesKey(data, "tab") ? 1 : tabs.length - 1)) % tabs.length;
				this.rows = [];
				this.offset = 0;
			} else {
				const index = this.index;
				const row = this.rows[index];
				if (tabs[this.tab] === "Workers" && (matchesKey(data, "x") || matchesKey(data, "r"))) {
					this.workerAction(matchesKey(data, "x") ? "Interrupt" : "Retry", row?.worker);
					return;
				}
				if (tabs[this.tab] === "PRs" && matchesKey(data, "r")) {
					void this.app.command({ kind: "refresh" }).catch(error => {
						this.message = String(error);
						this.tui.requestRender();
					});
					return;
				}
				if (!row) return;
				if (tabs[this.tab] === "PRs" && this.selectedPR?.scope.url === row.key) {
					const target = this.selectedPR;
					const action = matchesKey(data, "a") ? "ready" : matchesKey(data, "m") ? (target.autonomous ? "accept" : "merge")
						: matchesKey(data, "f") ? "grant" : matchesKey(data, "x") ? "revoke" : undefined;
					if (action) {
						const lines = target.options[action];
						if (typeof lines === "string") throw new Error(lines);
						this.prPrompt = { action, target, lines, offset: 0, visible: false };
						return;
					}
				}
				if (tabs[this.tab] === "PRs" && matchesKey(data, "o")) {
					const opener = spawn(process.platform === "darwin" ? "open" : "xdg-open", [row.key], { detached: true, stdio: "ignore" });
					const report = (message: string) => {
						this.message = message;
						this.tui.requestRender();
					};
					opener.once("error", error => report(error.message));
					opener.once("exit", code => { if (code !== 0) report(`Could not open ${row.key}`); });
					opener.unref();
					return;
				}
				const { id } = row;
				if (matchesKey(data, "j") || matchesKey(data, "down")) this.selections[this.tab] = this.rows[index + 1]?.key ?? row.key;
				else if (matchesKey(data, "k") || matchesKey(data, "up")) this.selections[this.tab] = this.rows[index - 1]?.key ?? row.key;
				else if (matchesKey(data, "g")) this.selections[this.tab] = this.rows[0]?.key;
				else if (matchesKey(data, "shift+g")) this.selections[this.tab] = this.rows.at(-1)?.key;
				else if ((row.question || tabs[this.tab] === "Tasks") && matchesKey(data, "e")) {
					await this.edit(row, true);
					return;
				} else if (row.question && (matchesKey(data, "a") || matchesKey(data, "enter"))) {
					this.edit(row, false);
					return;
				} else if (tabs[this.tab] === "Tasks") {
					if (matchesKey(data, "space") && row.taskStatus) this.confirm = { action: row.pausedAt ? "Resume" : "Pause", id, expected: row.pausedAt ?? null };
					else if (matchesKey(data, "r") && row.worker) {
						this.workerAction("Retry", row.worker);
					} else if (matchesKey(data, "h") || matchesKey(data, "left") || (matchesKey(data, "enter") && this.expanded.has(id))) {
						if (!this.expanded.delete(id) && row.parent) this.selections[this.tab] = row.parent;
					} else if (row.branch && (matchesKey(data, "l") || matchesKey(data, "right") || matchesKey(data, "enter"))) {
						this.expanded.add(id);
					}
				}
				if (this.index !== index) this.offset = 0;
			}
		} catch (error) {
			this.message = error instanceof Error ? error.message : String(error);
		} finally {
			this.busy = false;
			this.tui.requestRender();
		}
	}

	private renderHelp(width: number, height: number, offset: number) {
		if (width < 12 || height < 3) return [truncateToWidth("? / Esc close", width)];
		const tab = tabs[this.tab];
		const target = tab === "Tasks" ? "Move selection" : "Scroll details";
		const lines = [
			...paneHelp[tab],
			...tab === "PRs" ? [
				...this.selectedPR?.autonomous ? [
					"AUTONOMOUS · Bakery handles routine decisions",
					...this.selectedPR.canAccept ? ["m   Confirm new merge destination"] : [],
				] : [
					"a / m   Toggle ready / merge permission independently, even in advance",
					"f / x   Inspect and grant pending / revoke granted feedback",
					"! requested · ✓ granted",
				],
				"T unresolved threads · Bakery checks outstanding PRs every two minutes, even while paused.",
			] : [],
			`Ctrl-U / Ctrl-D   ${target} half a page up / down`,
			`Page Up / Page Down   ${target} a page up / down`,
			accent("All panes"),
			"Tab / Shift-Tab   Next / previous pane",
			"j / Down   Next row",
			"k / Up   Previous row",
			"g / G   First / last row",
			"P   Pause or resume all",
			"d   Dismiss visible warning",
			"q   Confirm quit",
			"Ctrl-C   Quit immediately",
			"?   Toggle help",
		].flatMap(line => wrapTextWithAnsi(line, width));
		const size = height - 2;
		const max = Math.max(0, lines.length - size);
		const from = this.helpOffset = Math.max(0, Math.min(offset, max));
		const hints = width < 25 ? "?/Esc  j/k" : "?/Esc close   j/k scroll";
		return [accent(`${tab} help`), ...lines.slice(from, from + size), muted(max ? hints : "?/Esc close")];
	}

	render(width: number): string[] {
		const tab = tabs[this.tab];
		const view = this.view = this.app.frame({ tab, key: this.selections[this.tab], expanded: tab === "Tasks" ? [...this.expanded] : [] });
		const stopping = this.stopping();
		if (this.helpOffset !== undefined && !stopping) {
			return this.renderHelp(width, this.tui.terminal.rows, this.helpOffset);
		}
		this.policyVisible = false;
		const remaining = view.remaining;
		const notice = view.warning;
		const notifications = notice && this.dismissedWarning !== notice.key
			? notice.text.split("\n").flatMap(line => wrapTextWithAnsi(warning(plain(line)), width)) : [];
		const monitor = view.monitor;
		if (monitor.authFailed) notifications.push(warning("GitHub authentication failed · check gh auth login"));
		const banner = [...notifications, ...(view.globalPaused ? [warning(remaining
			? `Pausing · ${remaining} worker${remaining === 1 ? "" : "s"} remaining`
			: "Paused · safe to quit")] : [])];
		const height = this.tui.terminal.rows - banner.length;
		const frame = (body: string[]) => [...banner, ...body].map(line => truncateToWidth(line, width));
		if (this.prPrompt && !stopping) {
			const prompt = this.prPrompt;
			prompt.visible = width >= 24 && height >= 5;
			if (!prompt.visible) return frame(["Resize or Esc to cancel"]);
			const lines = prompt.lines.flatMap(line => renderDetail(line, width));
			const size = height - 1;
			const from = prompt.offset = Math.max(0, Math.min(prompt.offset, lines.length - size));
			const scroll = lines.length > size ? ` · j/k scroll ${from + 1}–${from + size}/${lines.length}` : "";
			return frame([...lines.slice(from, from + size), warning(`y yes · n/Esc cancel${scroll}`)]);
		}
		if (width < 12 || height < 5) return frame([this.confirm ? `${this.confirm.action}? y/n` : "Resize terminal"]);
		const { counts, requests } = view;
		const nav = tabs.map((name, i) => {
			const label = name === "PRs" ? name : `${name} ${counts[name]}${name === "Inbox" && requests ? " ! GUIDANCE" : ""}`;
			return i === this.tab ? accent(`[${label}]`) : requests && name === "Inbox" ? warning(label) : label;
		});
		const running = view.active.map(id => `#${id}`).join(" ");
		const draft = this.draft;
		const help = draft || this.confirm ? "" : muted("   ? help");
		const lines = [accent("Bakery") + "   " + nav.join("   ") + help + muted(running ? `   ▶ ${running}` : "   idle")];
		const message = stopping ? "Stopping…" : this.busy ? "Working…" : this.message || view.notice;
		const footer = message ? [warning(plain(message))] : [];
		if (tab === "Tasks" && !draft && !this.confirm && !stopping) {
			if (this.policyPrompt && !view.missingPolicies.has(this.policyPrompt.repo)) this.policyPrompt = undefined;
			for (const repo of view.missingPolicies) {
				if (!this.deferred.has(repo)) this.policyPrompt ??= { repo };
			}
			if (this.policyPrompt) {
				const { repo, choice } = this.policyPrompt;
				const prompt = ["Choose delivery policy for all tasks in:", JSON.stringify(repo), "",
					"1  Local — rebase and fast-forward the clean default branch after validation.",
					"2  PR — publish drafts and supervise through merge (signoff by default).", "",
					choice ? `Enter saves ${choice} · Esc defers` : "1/2 select · Esc defer · q quit"];
				const body = prompt.flatMap(line => renderDetail(line, width));
				if (body.length > height) return frame(["Resize terminal or Esc to defer"]);
				this.policyVisible = true;
				return frame([...body, ...footer].slice(0, height));
			}
		}
		let detail: Detail[];
		let hints: string;
		let run: NonNullable<Frame["selected"]>["run"];
		if (draft) {
			const pending = draft.pendingContext;
			if (pending && view.selected?.key === pending.key && view.rows.find(row => row.key === pending.key)?.question?.version === pending.version) {
				draft.context = [...view.selected.detail, ...draft.context.slice(1)];
				draft.pendingContext = undefined;
				this.offset = Infinity;
			}
			draft.editor.focused = this.focused;
			detail = draft.context;
			hints = `^S ${draft.guidance ? "save" : "send"}   Esc cancel   Enter newline   ^U/D context`;
			footer.unshift(accent(draft.guidance ? `Guidance #${draft.id} + descendants · empty clears · no sandbox grants` : `Reply to #${draft.id}`),
				...draft.editor.render(width));
		} else {
			this.rows = view.rows;
			if (tab === "Workers" && !view.loading) {
				for (const key of this.positions.keys()) if (!this.rows.some(row => row.key === key)) this.positions.delete(key);
			}
			const row = this.rows[this.index];
			const selected = view.selected?.key === row?.key ? view.selected : undefined;
			const pr = this.selectedPR = selected?.pr;
			if (tab === "PRs" && this.selections[this.tab] !== row?.key) this.offset = 0;
			if (!view.loading) this.selections[this.tab] = row?.key;
			detail = selected?.detail ?? [view.loading ? "Loading…" : tab === "Tasks" ? "Assign a backlog item to bakery to start." : tab === "Inbox" ? "No questions for you." : "No worker activity yet."];
			run = selected?.run;
			const pause = view.globalPaused ? "resume" : "pause";
			if (tab === "PRs") {
				const { refreshing, refreshed, error, cooldown } = monitor;
				const failed = monitor.failed;
				const spinner = "◐◓◑◒"[Math.floor(Date.now() / 1000) % 4];
				const progress = refreshing ? accent(`${spinner} Refreshing GitHub…`)
					: muted(refreshed !== undefined ? `GitHub snapshot ${age(refreshed)}` : "No GitHub snapshot");
				lines.push(progress + (failed ? warning(` · ${failed} failed · stale or unknown`) : ""));
				if (error && !refreshing) lines.push(warning(error));
				if (cooldown > Date.now()) lines.push(warning(`GitHub rate limited until ${new Date(cooldown).toLocaleString()}`));
				if (!row && !view.loading) detail = refreshing || error ? [] : ["No open pull requests."];
				const actions = pr?.autonomous ? (pr.canAccept ? "m accept target  " : "") : "a ready  m merge  f grant / x revoke feedback  ";
				hints = `r reload  o browser  ${actions}^U/D details`;
			} else if (tab === "Tasks") {
				hints = `Tab views  j/k  ^U/D half  PgUp/Dn page  h/l fold  Space ${row?.pausedAt ? "resume" : "pause"}  r retry  P ${pause} all  q quit`;
			} else {
				const actions = tab === "Inbox" ? "a answer   e guidance" : "x interrupt   r retry";
				hints = `Tab views  P ${pause} all  q quit  j/k move  ${actions}  ^U/D details`;
			}
		}
		if (notice && this.dismissedWarning !== notice.key && !draft) hints = `d dismiss · ${hints}`;
		const prompt = this.confirm;
		if (prompt) {
			if (prompt.action === "Quit" && remaining) {
				const text = view.globalPaused ? "Quitting interrupts wind-down." : "Quitting interrupts work. Cancel and press P first to pause all.";
				footer.push(...wrapTextWithAnsi(warning(text), width));
			}
			const question = prompt.action === "Quit" ? "Quit and stop workers"
				: "id" in prompt ? `${prompt.action} #${prompt.id}` : prompt.action;
			footer.push(warning(`${plain(question)}?  y yes · n/Esc cancel`));
		} else if (draft) footer.push(muted(hints));
		else {
			const suffix = "  ? help";
			footer.push(truncateToWidth(muted(hints), width - suffix.length) + muted(suffix));
		}
		if (!draft) {
			const available = height - lines.length - footer.length - 1; // Divider.
			let size = Math.max(1, Math.floor(height / 3));
			if (tab === "PRs") size = Math.min(size, Math.max(0, available - 1));
			if (tab === "Tasks") {
				const minimum = Math.max(1, Math.min(3, Math.floor(available / 2)));
				size = this.page = Math.max(minimum, available - taskDetailHeight);
			}
			const index = this.index;
			const start = Math.max(0, Math.min(index - Math.floor(size / 2), this.rows.length - size));
			for (const r of this.rows.slice(start, start + size)) {
				const badge = r.taskStatus ? `${taskBadges[r.taskStatus]}  ` : "";
				const label = plain(r.label);
				lines.push(r === this.rows[index] ? accent("› ") + badge + accent(label) : `  ${badge}${label}`);
			}
			if (tab === "Tasks") {
				while (lines.length < 1 + size) lines.push("");
				lines.push(muted("─".repeat(width)));
				const room = Math.max(0, available - size);
				// Preserve at least one row per status field before spending space on continuations.
				const priority = detail.filter(entry => typeof entry !== "string" && entry.kind === "field" &&
					["Status", "Error", "Blocked"].includes(entry.label)).length;
				if (priority >= room) detail = detail.slice(1);
				let extra = room - priority - 1; // Reserve the title when it fits.
				for (const entry of detail) {
					if (lines.length + footer.length >= height) break;
					const rows = typeof entry === "string" ? [plain(entry)] : renderDetail(entry, width, extra > 0);
					lines.push(...rows);
					extra -= rows.length - 1;
				}
				while (lines.length + footer.length < height) lines.push("");
				return frame([...lines, ...footer].slice(-height));
			}
		}
		const { discarded, backgroundTasks: background } = run ?? {};
		if (background?.length) {
			const available = height - lines.length - footer.length - 2; // Divider and one activity row.
			footer.unshift(...renderWidget(background, width, height, taskTheme, { available, jobsHint: false }));
		}
		const chunks = detail.map(entry => renderDetail(entry, width));
		const wrapped = chunks.flat();
		this.page = Math.max(1, height - lines.length - footer.length - 1);
		const max = Math.max(0, wrapped.length - this.page);
		const from = this.offset = run ? this.workerOffset(view.selected!.key, discarded ?? 0, detail, chunks, max) : Math.min(this.offset, max);
		const range = max ? ` ${from + 1}–${from + this.page}/${wrapped.length} ` : "";
		const discardedNotice = discarded ? ` ${discarded} older ${discarded === 1 ? "entry" : "entries"} discarded ` : "";
		lines.push(muted((range + discardedNotice).padEnd(width, "─")),
			...wrapped.slice(from, from + this.page));
		while (lines.length + footer.length < height) lines.push("");
		return frame([...lines, ...footer].slice(-height));
	}
}

export async function runUI(app: Client): Promise<void> {
	const tui = new TuiAltScreen(new ProcessTerminal(), false, undefined, { mouse: false });
	let finish!: () => void;
	const done = new Promise<void>(resolve => { finish = resolve; });
	const screen = new Dashboard(app, tui, finish, () => app.stopping);
	tui.addChild(screen);
	tui.setFocus(screen);
	app.changed = () => app.stopping ? finish() : tui.requestRender();
	const clock = setInterval(() => screen.tick(), 1000);
	let failure: Error | undefined;
	const fail = (error: Error) => { failure = error; app.stop(); };
	process.on("uncaughtException", fail);
	try {
		tui.start();
		if (!app.stopping) await done;
		await app.quit();
		await tui.terminal.drainInput(150);
		if (failure) throw failure;
	} finally {
		process.off("uncaughtException", fail);
		clearInterval(clock);
		app.changed = undefined;
		tui.stop();
	}
}
