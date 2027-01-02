// Temporary text format until structured asks land (exts/backlog/SCHEMA.md).
export function formatQuestion(question: string, context: string, recommendation: string) {
	return `Question:\n${question}\n\nContext:\n${context}\n\nRecommendation:\n${recommendation}`;
}

export function parseQuestion(text: string) {
	if (!text.startsWith("Question:\n")) return;
	const parts = text.slice("Question:\n".length).split(/\n\n(Context|Recommendation):\n/);
	if (parts.length !== 5 || parts[1] !== "Context" || parts[3] !== "Recommendation") return;
	return { question: parts[0], context: parts[2], recommendation: parts[4] };
}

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
