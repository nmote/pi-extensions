import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Container, replaceControlCharacters, Spacer, stripTerminalSequences, Text } from "@earendil-works/pi-tui";
import { SUBAGENT_NOTIFICATION_TYPE, VIBE_RECOVERY_WARNING } from "./coordinator.ts";
import { readOutcomeDetails } from "./state.ts";
import { formatActivity, formatCost, formatElapsedTime, formatExpandedMetadata, statusIcon } from "./status.ts";

function plainText(text: string): string {
	return stripTerminalSequences(text).replaceAll("\r\n", "\n").split("\n").map(replaceControlCharacters).join("\n");
}

class OutcomePreview extends Text {
	override render(width: number): readonly string[] {
		const lines = super.render(width);
		return lines.length > 6 ? [...lines.slice(0, 5), "…"] : lines;
	}
}

export function registerOutcomeRenderer(pi: ExtensionAPI): void {
	pi.registerMessageRenderer(SUBAGENT_NOTIFICATION_TYPE, (message, { expanded, outputPad, keyHint, keyText }, theme) => {
		const details = readOutcomeDetails(message.details);
		const content = message.content;
		if (!details || typeof content !== "string") return undefined;
		const { cards } = details;
		if (cards.some(({ outputStart, outputEnd }, index) => outputStart > outputEnd || outputEnd > content.length
			|| (index > 0 && outputStart < cards[index - 1]!.outputEnd))) return undefined;

		const result = new Container();
		for (const card of cards) {
			const { childId, taskNumber, status, sessionFile, backend, recoverable, presentation, outputStart, outputEnd } = card;
			const snapshot = presentation && { ...presentation, id: childId, taskNumber, status, sessionFile, backend, recoverable };
			const output = plainText(content.slice(outputStart, outputEnd));
			const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
			const icon = theme.fg(status === "failed" ? "error" : "success", statusIcon(status));
			const title = plainText(`${snapshot?.agent ?? "Subagent"} (${childId}) · task #${taskNumber}`);
			const stats = snapshot ? ` · ${formatElapsedTime(snapshot)} · ${formatCost(snapshot)} · ${snapshot.usage.totalTokens} tokens` : "";
			box.addChild(new Text(`${icon} ${theme.bold(title)}${theme.fg("muted", stats)}`, 0, 0));
			box.addChild(new Spacer(1));
			const Body = expanded ? Text : OutcomePreview;
			box.addChild(new Body(theme.fg("customMessageText", output), 0, 0));
			if (status === "failed" && recoverable && backend === "vibe") {
				box.addChild(new Text(theme.fg("warning", VIBE_RECOVERY_WARNING), 0, 0));
			}
			if (expanded) {
				const activity = snapshot && formatActivity(snapshot);
				const metadata = [
					`- Status: ${status}${recoverable ? " (recoverable)" : ""}`,
					`- Backend: ${backend ?? "pi"}`,
					snapshot ? formatExpandedMetadata(snapshot) : sessionFile && `- Saved session: ${sessionFile}`,
					presentation?.vibeSessionId && `- Vibe session: ${presentation.vibeSessionId}`,
					activity && `\nRecent activity\n${activity}`,
					(status === "idle" || recoverable) && "\nUse subagent_continue for a follow-up.",
				].filter(Boolean).join("\n");
				box.addChild(new Spacer(1));
				box.addChild(new Text(theme.fg("muted", plainText(metadata)), 0, 0));
			}
			if (result.children.length) result.addChild(new Spacer(1));
			result.addChild(box);
		}
		if (!expanded && keyText("app.tools.expand")) {
			result.addChild(new Text(keyHint("app.tools.expand", "to expand outcomes"), outputPad, 0));
		}
		return result;
	});
}
