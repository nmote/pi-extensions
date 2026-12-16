/**
 * Configuration loading for the sandbox extension.
 *
 * Config lives at <agent-dir>/extensions/sandbox.json, outside project control.
 * A missing file means the sandbox is disabled. A present file is strict:
 * `enabled` is required and must be a boolean, root lists must be arrays of
 * strings, unknown keys are rejected, and any import failure throws, so an
 * invalid sandbox policy is visible and never silently runs tools unrestricted.
 *
 * A config may declare `imports` (file paths; there are no builtins). Each
 * import loads first and merges underneath this file's own values, with the
 * same path expansion, depth-first deduplication and cycle/depth checks as
 * auto-approve (see shared/import-path.ts): root lists concatenate
 * imports-first, `enabled` is a scalar override.
 */

import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { ImportResolutionError, resolveImportedConfig } from "../shared/import-path.ts";

export interface SandboxConfig {
	/** Required in any present config file; missing file means disabled. */
	enabled: boolean;
	/** Extra roots (beyond cwd and write roots) where read is allowed. `~` expands. */
	readRoots: string[];
	/** Extra roots (beyond cwd) where write is allowed. `~` expands. */
	writeRoots: string[];
	/** Roots that stay denied for reads and host mutation despite broader grants. `~` expands. */
	denyReadRoots: string[];
}

export function sandboxConfigPath(): string {
	return join(getAgentDir(), "extensions", "sandbox.json");
}

const LIST_KEYS = ["readRoots", "writeRoots", "denyReadRoots"] as const;
type ListKey = (typeof LIST_KEYS)[number];
const KNOWN_KEYS = new Set<string>(["imports", "enabled", ...LIST_KEYS]);

type RawSandboxConfig = Record<string, unknown>;

function validateRawSandbox(raw: RawSandboxConfig, file: string): void {
	for (const key of Object.keys(raw)) {
		if (!KNOWN_KEYS.has(key)) {
			throw new ImportResolutionError(`sandbox: unsupported config key "${key}" in ${file}`);
		}
	}
	if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
		throw new ImportResolutionError(`sandbox: "enabled" must be a boolean in ${file}`);
	}
	for (const key of LIST_KEYS) {
		const value = raw[key];
		if (value === undefined) continue;
		if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
			throw new ImportResolutionError(`sandbox: "${key}" must be an array of strings in ${file}`);
		}
	}
}

/** Root lists concatenate imports-first; `enabled` is a scalar override; `imports` drops out. */
function mergeRawSandbox(base: RawSandboxConfig, overlay: RawSandboxConfig): RawSandboxConfig {
	const result: RawSandboxConfig = {};
	for (const key of LIST_KEYS) {
		const left = Array.isArray(base[key]) ? (base[key] as unknown[]) : [];
		const right = Array.isArray(overlay[key]) ? (overlay[key] as unknown[]) : [];
		if (left.length > 0 || right.length > 0) result[key] = [...left, ...right];
	}
	if (overlay.enabled !== undefined) result.enabled = overlay.enabled;
	else if (base.enabled !== undefined) result.enabled = base.enabled;
	return result;
}

/**
 * Load the sandbox config. Throws ImportResolutionError on any invalid file,
 * import or value; a missing file returns the disabled default.
 */
export function loadSandboxConfig(path = sandboxConfigPath()): SandboxConfig {
	try {
		lstatSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { enabled: false, readRoots: [], writeRoots: [], denyReadRoots: [] };
		}
		throw error;
	}

	const raw = resolveImportedConfig<RawSandboxConfig>(path, homedir(), {
		label: "sandbox",
		merge: mergeRawSandbox,
		validateRaw: validateRawSandbox,
	});
	if (typeof raw.enabled !== "boolean") {
		throw new ImportResolutionError(`sandbox: "enabled" is required and must be a boolean: ${path}`);
	}
	const roots = (key: ListKey): string[] => (Array.isArray(raw[key]) ? (raw[key] as string[]) : []);
	return {
		enabled: raw.enabled,
		readRoots: roots("readRoots"),
		writeRoots: roots("writeRoots"),
		denyReadRoots: roots("denyReadRoots"),
	};
}
