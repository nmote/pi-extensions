import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { SUBAGENT_ORIGIN_ENV, SUBAGENT_RUN_ID_ENV, SUBAGENT_TOKEN_ENV } from "../shared/subagent-protocol.ts";
import { loadBacklogConfig } from "./config.ts";
import { canonical, expandHome, repoRoot } from "./repo.ts";
import type { BacklogItem } from "./store.ts";

/** Capture once per session. Repo labels can follow local remotes; authority cannot. */
export function sessionOrigin(cwd: string): string {
	if (process.env[SUBAGENT_TOKEN_ENV] || process.env[SUBAGENT_RUN_ID_ENV]) return process.env[SUBAGENT_ORIGIN_ENV] ?? "";
	try {
		const physical = realpathSync.native(cwd);
		return repoRoot(physical, true) ?? physical;
	} catch {
		return "";
	}
}

export function bakeryGuard(origin: string, home?: string) {
	const roots = loadBacklogConfig(undefined, true).protectedRoots
		.map(root => canonical(resolve(expandHome(root, home))))
		.sort((a, b) => b.length - a.length);
	if (!roots.length) return;

	function containing(path: string) {
		return roots.find(root => {
			const rest = relative(root, path);
			return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
		});
	}

	const allowed = isAbsolute(origin) ? containing(origin) : undefined;
	return (item: BacklogItem) => {
		if (item.assignedTo !== "bakery") return;
		for (const repo of item.repos) {
			const path = expandHome(repo, home);
			if (!isAbsolute(path)) throw new Error(`Cannot authorize Bakery repository ${repo}`);
			const target = canonical(resolve(path));
			for (const path of [target, repoRoot(target)]) {
				const root = path && containing(path);
				if (root && root !== allowed) throw new Error(`Bakery work in protected root ${root} requires a session there`);
			}
		}
	};
}
