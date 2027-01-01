export const marker = "pi-worktree";

export function validToken(name: string, token: string): boolean {
	return token.startsWith(`${name}\n`) && /^[0-9a-f-]{36}$/.test(token.slice(name.length + 1));
}

export function registrations(porcelain: string) {
	return porcelain.split("\0\0").filter(Boolean).map(record => {
		const [first, ...fields] = record.split("\0");
		const field = (key: string) => fields.find(f => f.startsWith(`${key} `))?.slice(key.length + 1);
		return { path: first.slice("worktree ".length), head: field("HEAD") ?? "", branch: field("branch")?.replace(/^refs\/heads\//, ""),
			locked: fields.includes("locked") || field("locked") !== undefined };
	});
}
