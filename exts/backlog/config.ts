import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { expandHome } from "./repo.ts";

export type GraphTheme = "light" | "dark";

export function isGraphTheme(value: unknown): value is GraphTheme {
	return value === "light" || value === "dark";
}

export function backlogConfigPath(agentDir = getAgentDir()): string {
	return join(agentDir, "extensions", "backlog.json");
}

interface BacklogConfig {
	graphTheme: GraphTheme;
	protectedRoots: string[];
}

export function loadBacklogConfig(path = backlogConfigPath(), strict = false): BacklogConfig {
	const defaults: BacklogConfig = { graphTheme: "light", protectedRoots: [] };
	try {
		try { lstatSync(path); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaults;
			throw error;
		}
		const raw = JSON.parse(readFileSync(path, "utf8"));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("expected an object");
		const { graphTheme = raw.theme === undefined ? "light" : raw.theme, protectedRoots = [] } = raw;
		if (!isGraphTheme(graphTheme)) throw new Error('expected graphTheme "light" or "dark"');
		if (!Array.isArray(protectedRoots) || !protectedRoots.every(root => typeof root === "string" &&
			root === root.trim() && !root.includes("\0") && isAbsolute(expandHome(root)))) {
			throw new Error("expected protectedRoots to be an array of absolute paths");
		}
		return { graphTheme, protectedRoots };
	} catch (error) {
		const message = `backlog: invalid config ${path}: ${error instanceof Error ? error.message : String(error)}`;
		if (strict) throw new Error(message);
		console.error(message);
		return defaults;
	}
}
