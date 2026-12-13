import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, replaceControlCharacters, stripTerminalSequences, Text } from "@earendil-works/pi-tui";
import type { SubagentSnapshot } from "./manager.ts";
import { formatModel } from "./status.ts";

function plain(text: string): string {
	return replaceControlCharacters(stripTerminalSequences(text));
}

export function renderReceipt(
	operation: "spawn" | "continue",
	results: SubagentSnapshot[],
	expanded: boolean,
	theme: Theme,
	parentCwd: string,
): Component {
	const count = results.length;
	const title = operation === "continue" ? "Dispatched follow-up" : `Dispatched ${count} ${count === 1 ? "task" : "tasks"}`;
	const lines = [theme.fg("toolTitle", theme.bold(title))];
	for (const result of results) {
		lines.push(`${theme.fg("muted", "↳ ")}${theme.fg("accent", plain(result.id))} · task ${result.taskNumber ?? 1} · ${plain(result.agent)} · ${plain(formatModel(result))}`);
		if (expanded || result.cwd !== parentCwd) lines.push(theme.fg("dim", `  cwd: ${plain(result.cwd)}`));
		if (expanded) {
			lines.push(theme.fg("dim", `  Backend: ${result.backend ?? "pi"}`));
			lines.push(theme.fg("dim", `  Task: ${result.task.split(/\r?\n/).map(plain).join("\n    ")}`));
		}
	}
	return new Text(lines.join("\n"), 0, 0);
}
