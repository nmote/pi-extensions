import { existsSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { realPathOf } from "../auto-approve/realpath.ts";
import { backlogDir, isItemId } from "../backlog/store.ts";
import type { SandboxConfig } from "./config.ts";

export type Roots = { readRoots: string[]; writeRoots: string[] };
export type PolicyList = "denyRead" | "allowRead" | "allowWrite" | "denyWrite";
export interface Policy {
	filesystem: Record<PolicyList, { path: string; literal: true }[]>;
	provenance: { list: PolicyList; path: string; sources: string[] }[];
	targets: Map<string, string | undefined>;
}

interface Inputs {
	cwd: string;
	auto: Roots;
	config: SandboxConfig;
	grants: Roots;
	runtime: Roots;
	backlog?: string;
	sharedGit?: string;
	platform?: NodeJS.Platform;
	home?: string;
}

function platformRoots(platform: NodeJS.Platform): string[] {
	if (platform === "darwin") return ["/Users", "/Volumes", "/home", "/Network", "/net", "/private/var/root"];
	if (platform === "linux" && process.getuid) {
		const run = `/run/user/${process.getuid()}`;
		return ["/home", "/root", "/media", "/mnt", "/run/media", "/net", `${run}/gvfs`, `${run}/doc`];
	}
	throw new Error(`Unsupported sandbox platform: ${platform}`);
}

function contains(parent: string, path: string): boolean {
	const rel = relative(parent, path);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// Only the active task pins its slot. Never persist a reusable slot as a grant.
export function grantIdentity(cwd: string, target: string | undefined): string | undefined {
	if (!target || !/\/\.worktrees\/pool(?:\/|$)/i.test(target)) return target;
	const claim = /\/\.worktrees\/backlog\/([^/]+)$/.exec(cwd);
	if (!claim || !isItemId(claim[1])) return;
	try {
		const link = readlinkSync(cwd);
		if (!/^\.\.\/pool\/[1-9]\d*$/.test(link)) return;
		const slot = resolve(dirname(cwd), link);
		if (realPathOf(cwd) === slot && contains(slot, target)) return resolve(cwd, relative(slot, target));
	} catch { /* Not a live task claim. */ }
}

const data = "/System/Volumes/Data";

export function buildPolicy({ cwd, auto, config, grants, runtime, sharedGit, backlog = backlogDir(), platform = process.platform, home = homedir() }: Inputs): Policy {
	const targets: Policy["targets"] = new Map();
	const lists: Record<PolicyList, Map<string, Set<string>>> = {
		denyRead: new Map(), allowRead: new Map(), allowWrite: new Map(), denyWrite: new Map(),
	};
	function add(list: PolicyList, path: string, source: string) {
		const sources = lists[list].get(path) ?? new Set();
		sources.add(source);
		lists[list].set(path, sources);
	}
	function include(list: PolicyList, paths: string[], source: string) {
		for (const value of paths) {
			if (!value || value.includes("\0") || /^~[^/]/.test(value)) throw new Error(`Invalid sandbox root in ${source}`);
			const path = value === "~" ? home : value.startsWith("~/") ? resolve(home, `./${value.slice(2)}`) : resolve(cwd, value);
			const target = realPathOf(path);
			if (!target && !source.startsWith("platform:")) throw new Error(`Unresolvable sandbox root: ${path}`);
			if (source.startsWith("grants.") && grantIdentity(cwd, target) !== value) throw new Error(`Confirmed grant changed: ${value}. Review guidance again.`);
			if (platform === "linux" && list === "allowWrite" && !existsSync(path)) {
				throw new Error(`Linux requires an existing write root: ${path}`);
			}
			targets.set(path, target);
			for (const form of new Set([path, target ?? path])) {
				add(list, form, source);
				if (platform === "darwin" && (list === "denyRead" || list === "denyWrite")) {
					if (form.startsWith(`${data}/`)) add(list, form.slice(data.length), source);
					else if (!form.startsWith("/System/")) add(list, data + form, source);
				}
			}
		}
	}
	include("denyRead", platformRoots(platform), `platform:${platform}`);
	include("denyRead", [home], "home");
	include("denyRead", config.denyReadRoots, "config.denyReadRoots");
	if (platform === "darwin" && sharedGit) {
		const git = sharedGit.toLowerCase();
		const denied = [...lists.denyRead].some(([deny, sources]) => sources.has("config.denyReadRoots") &&
			(contains(deny.toLowerCase(), git) || contains(git, deny.toLowerCase())));
		if (!denied) {
			include("allowWrite", [sharedGit], "linked worktree: shared .git");
			if (targets.get(sharedGit) !== sharedGit) throw new Error("Shared Git directory changed");
		}
		// SRT's mandatory hooks rule is scoped to the launch cwd.
		include("denyWrite", [resolve(sharedGit, "hooks")], "linked worktree: Git hooks");
	}
	// SRT applies literal write denies after grants and pins their ancestors against moves.
	include("denyWrite", [backlog], "backlog");
	include("allowWrite", [cwd], "cwd");
	for (const [name, roots] of Object.entries({ auto, config, grants, runtime })) {
		include("allowRead", roots.readRoots, `${name}.readRoots`);
		include("allowWrite", roots.writeRoots, `${name}.writeRoots`);
	}
	for (const [path, sources] of lists.allowWrite) {
		for (const deny of lists.denyRead.keys()) {
			if (contains(deny, path)) for (const source of sources) add("allowRead", path, source);
			// Protecting the denied leaf alone cannot prevent renaming a writable ancestor.
			if (deny !== path && contains(path, deny)) throw new Error(`Unsupported nested sandbox denial: ${deny} inside ${path}`);
		}
	}
	for (const path of lists.allowRead.keys()) {
		for (const deny of lists.denyRead.keys()) {
			if (deny !== path && contains(path, deny)) throw new Error(`Unsupported nested sandbox denial: ${deny} inside ${path}`);
		}
	}
	const filesystem: Policy["filesystem"] = { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] };
	const provenance: Policy["provenance"] = [];
	for (const list of Object.keys(lists) as PolicyList[]) {
		for (const [path, sources] of lists[list]) {
			filesystem[list].push({ path, literal: true });
			provenance.push({ list, path, sources: [...sources] });
		}
	}
	return { filesystem, provenance, targets };
}

export function validatePolicy({ targets }: Policy): void {
	for (const [path, target] of targets) {
		if (realPathOf(path) !== target) throw new Error(`Sandbox root changed: ${path}. Reload to review the policy.`);
	}
}
