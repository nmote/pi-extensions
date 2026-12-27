export type Choice = string | readonly [value: string, description: string];

export function complete(prefix: string, choices: Iterable<Choice>, base = "") {
	const matches = [];
	for (const choice of choices) {
		const [label, description] = typeof choice === "string" ? [choice] : choice;
		if (label.startsWith(prefix)) matches.push({ value: base + label, label, description });
	}
	return matches.length ? matches : null;
}

// Pi replaces the entire argument string, not just the final word.
export function completeWord(prefix: string, choices: (words: string[]) => readonly Choice[]) {
	const words = prefix.trimStart().split(/\s+/);
	const partial = words.pop()!;
	return complete(partial, choices(words), words.length ? `${words.join(" ")} ` : "");
}
