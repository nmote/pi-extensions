type Kind = "assignment" | "resume" | "steer" | "pause";

export function envelope(id: string, kind: Kind, text: string, receipt?: string) {
	return `[Bakery #${id} ${kind}${receipt ? ` receipt:${receipt}` : ""}]\n${text}`;
}

export function parseHeader(id: string, content: string | readonly { type: string; text?: string }[]) {
	const text = typeof content === "string" ? content : content.find(part => part.type === "text")?.text ?? "";
	const match = /^\[Bakery #(\S+) (assignment|resume|steer|pause)(?: receipt:([a-f0-9]{32}))?\](?:\n|$)/.exec(text);
	if (!match || match[1] !== id || (match[2] === "pause" && match[3])) return;
	return { kind: match[2] as Kind, receipt: match[3] };
}
