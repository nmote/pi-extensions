import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Box, Container, Key, Markdown, matchesKey, sliceByColumn, Spacer, Text, visibleWidth, type Component } from "@earendil-works/pi-tui";

const shortcut = Key.ctrlAlt("o");

const labels = { user: "You", assistant: "Assistant", nudge: "Autonomy nudge" };

// Text pads its lines to the full render width, which defeats HStack's intrinsic
// measurement, so the header right-aligns the timestamp itself at render time.
class MessageHeader implements Component {
	constructor(
		private readonly label: string,
		private readonly timestamp: string,
	) {}
	render(width: number): readonly string[] {
		const gap = Math.max(1, width - visibleWidth(this.label) - visibleWidth(this.timestamp));
		const line = `${this.label}${" ".repeat(gap)}${this.timestamp}`;
		// truncateToWidth would insert a full reset that cancels the Box background; slice by column instead
		return [visibleWidth(line) > width ? sliceByColumn(line, 0, Math.max(0, width - 1)) + "…" : line];
	}
	invalidate(): void {}
}

function formatTimestamp(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function conversationSnapshot(entries: SessionEntry[]) {
	const messages: Array<{ role: keyof typeof labels; text: string; timestamp: string }> = [];
	for (const entry of entries) {
		if (entry.type === "custom_message" && entry.customType === "autonomy-nudge" && entry.display && typeof entry.content === "string") {
			messages.push({ role: "nudge", text: entry.content, timestamp: entry.timestamp });
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role !== "user" && message.role !== "assistant") continue;
		const text = typeof message.content === "string" ? message.content : message.content.flatMap((block) => {
			if (block.type === "text") return [block.text];
			if (message.role === "user" && block.type === "image") return ["[Image attachment]"];
			return [];
		}).join("\n\n");
		if (text.trim()) messages.push({ role: message.role, text, timestamp: entry.timestamp });
	}
	return messages;
}

export default function (pi: ExtensionAPI) {
	let open = false;
	let close: (() => void) | undefined;

	async function toggle(ctx: ExtensionContext) {
		if (open) {
			close?.();
			return;
		}
		if (ctx.mode !== "tui") {
			ctx.ui.notify("Conversation reader requires regular terminal mode.", "error");
			return;
		}
		open = true;
		try {
			const messages = conversationSnapshot(ctx.sessionManager.getBranch());
			await ctx.ui.custom<void>((tui, theme, _keys, done) => {
				if (tui.mode !== "regular") throw new Error("Conversation reader requires regular mode; disable fullscreen in /settings.");
				const finish = () => {
					done();
					tui.requestRender(true);
				};
				close = finish;
				const content = new Container();
				content.addChild(new Text(theme.fg("accent", "Conversation snapshot"), 1, 0));
				for (const message of messages) {
					content.addChild(new Spacer(1));
					const box = new Box(1, 1, (text) => theme.bg(message.role === "user" ? "userMessageBg" : "customMessageBg", text));
					box.addChild(new MessageHeader(theme.bold(labels[message.role]), theme.fg("dim", formatTimestamp(message.timestamp))));
					box.addChild(new Markdown(message.text, 0, 0, getMarkdownTheme()));
					content.addChild(box);
				}
				if (messages.length === 0) content.addChild(new Text("No conversation messages.", 1, 0));
				content.addChild(new Spacer(1));
				content.addChild(new Text(theme.fg("dim", "End of snapshot · terminal scrollback to read · Ctrl+Alt+O / Escape to close"), 1, 0));
				return {
					render: (width) => content.render(width),
					invalidate: () => content.invalidate(),
					handleInput(data) {
						if (matchesKey(data, shortcut) || matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) finish();
					},
				};
			});
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
		} finally {
			open = false;
			close = undefined;
		}
	}

	pi.registerShortcut(shortcut, { description: "Toggle conversation-only snapshot", handler: toggle });
	pi.registerCommand("conversation-only", {
		description: "Read conversation text in terminal scrollback (regular mode only)",
		handler: async (_args, ctx) => toggle(ctx),
	});
	pi.on("session_shutdown", () => close?.());
}
