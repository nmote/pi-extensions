import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface AgentConfigPaths {
	root: string;
}

export function agentConfigPaths(agentDir = getAgentDir()): AgentConfigPaths {
	return {
		root: resolve(agentDir, "AGENT_CONFIG.md"),
	};
}

// A dangling symlink is a present, broken configuration, not an absent optional file.
export function optionalFileExists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}
