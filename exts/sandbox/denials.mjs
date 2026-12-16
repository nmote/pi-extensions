export function recordDenial(launches, text) {
	const operation = /^Sandbox: [^\n]*?\(\d+\) deny\(\d+\) file-(?:read|write)\b[\w-]*/.exec(text);
	if (!operation) return;
	const tag = /\nCMD64_([A-Za-z0-9+/=]+)_END_\w+_SBX$/.exec(text);
	if (!tag) return;
	const launch = launches.get(tag[1]);
	if (!launch) return;
	const target = text.slice(operation[0].length, tag.index).trimStart();
	if (!target.startsWith("/")) {
		if (launch.paths) return;
		launch.paths = new Set();
		return { type: "denied", id: launch.id };
	}
	launch.paths ??= new Set();
	if (launch.paths.has(target)) return;
	launch.paths.add(target);
	if (launch.paths.size === 10) launches.delete(tag[1]);
	return { type: "denied", id: launch.id, path: target };
}
