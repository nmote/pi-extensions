import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

export class ImportResolutionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ImportResolutionError";
	}
}

/** Maximum nesting depth for a JSON config import graph. */
export const MAX_IMPORT_DEPTH = 10;

/**
 * Hooks that make the shared import traversal reusable across config formats.
 *
 * - `label` prefixes every error message (e.g. "auto-approve").
 * - `merge(base, overlay)` merges an imported config underneath the importing
 *   one; list fields typically concatenate imports-first, scalars override.
 * - `resolveBuiltin(specifier, file)` maps a `builtin:` specifier to a file
 *   path; returning undefined rejects it as unknown. Without the hook every
 *   `builtin:` specifier is rejected.
 * - `validateRaw(raw, file)` checks one file's parsed content (before its own
 *   imports are merged) when a format wants per-file strictness.
 */
export interface ImportTraversalHooks<T> {
	label: string;
	merge: (base: T, overlay: T) => T;
	resolveBuiltin?: (specifier: string, importingFile: string) => string | undefined;
	validateRaw?: (raw: Record<string, unknown>, file: string) => void;
}

/**
 * Expand an import specifier declared by `importingFile`.
 *
 * `~` names the home directory, `~/...` is home-relative, absolute paths are
 * used as-is, and anything else resolves against the importing file's directory.
 */
export function expandImportPath(specifier: string, importingFile: string, homeDir: string): string {
	if (specifier === "~") return homeDir;
	if (specifier.startsWith("~/")) return resolve(homeDir, specifier.slice(2));
	if (specifier.startsWith("~")) {
		throw new ImportResolutionError(`Unsupported home-relative import "${specifier}" in ${importingFile}`);
	}
	return isAbsolute(specifier) ? resolve(specifier) : resolve(dirname(importingFile), specifier);
}

/** Validate that `path` names a readable file and return its canonical path. */
export function canonicalImportFile(path: string): string {
	let stats;
	try {
		stats = statSync(path);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new ImportResolutionError(`Cannot read imported file ${path}: ${detail}`);
	}

	if (!stats.isFile()) {
		throw new ImportResolutionError(`Imported path is not a file: ${path}`);
	}

	try {
		return realpathSync(path);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new ImportResolutionError(`Cannot resolve imported file ${path}: ${detail}`);
	}
}

/** Read and JSON-parse a config file, requiring a top-level object. */
export function readRawConfig(path: string, label: string): Record<string, unknown> {
	let source: string;
	try {
		source = readFileSync(path, "utf-8");
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new ImportResolutionError(`${label}: cannot read ${path}: ${detail}`);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(source);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new ImportResolutionError(`${label}: could not parse ${path}: ${detail}`);
	}

	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new ImportResolutionError(`${label}: config must be a JSON object: ${path}`);
	}
	return parsed as Record<string, unknown>;
}

/** The `imports` directive of a parsed config: an array of path-or-builtin specifiers. */
export function importSpecifiers(raw: Record<string, unknown>, label: string): string[] {
	const imports = raw.imports;
	if (imports === undefined) return [];
	if (!Array.isArray(imports)) {
		throw new ImportResolutionError(`${label}: "imports" must be an array of path strings`);
	}
	const specifiers = imports.filter((entry): entry is string => typeof entry === "string");
	if (specifiers.length !== imports.length) {
		throw new ImportResolutionError(`${label}: "imports" must be an array of path strings`);
	}
	return specifiers;
}

function resolveImported<T>(
	path: string,
	homeDir: string,
	depth: number,
	ancestors: string[],
	seen: Set<string>,
	hooks: ImportTraversalHooks<T>,
): T {
	if (depth > MAX_IMPORT_DEPTH) {
		throw new ImportResolutionError(`${hooks.label}: import nesting exceeds the maximum depth of ${MAX_IMPORT_DEPTH}: ${path}`);
	}

	const file = canonicalImportFile(path);
	const cycleStart = ancestors.indexOf(file);
	if (cycleStart !== -1) {
		const cycle = [...ancestors.slice(cycleStart), file].join(" -> ");
		throw new ImportResolutionError(`${hooks.label}: import cycle detected: ${cycle}`);
	}
	if (seen.has(file)) return {} as T;

	seen.add(file);
	const raw = readRawConfig(file, hooks.label);
	hooks.validateRaw?.(raw, file);
	const nextAncestors = [...ancestors, file];

	let merged = {} as T;
	for (const specifier of importSpecifiers(raw, hooks.label)) {
		let importedPath: string;
		if (specifier.startsWith("builtin:")) {
			const resolved = hooks.resolveBuiltin?.(specifier, file);
			if (resolved === undefined) {
				throw new ImportResolutionError(`${hooks.label}: unknown builtin import "${specifier}" in ${file}`);
			}
			importedPath = resolved;
		} else importedPath = expandImportPath(specifier, file, homeDir);
		const imported = resolveImported(importedPath, homeDir, depth + 1, nextAncestors, seen, hooks);
		merged = hooks.merge(merged, imported);
	}
	return hooks.merge(merged, raw as unknown as T);
}

/**
 * Resolve one JSON config file plus its import graph into a single merged
 * config. Imports load depth-first, deduplicated by canonical file identity,
 * with cycle and depth checks, and merge underneath the importing file's own
 * values. Throws ImportResolutionError on any failure.
 */
export function resolveImportedConfig<T>(rootPath: string, homeDir: string, hooks: ImportTraversalHooks<T>): T {
	return resolveImported(rootPath, homeDir, 0, [], new Set<string>(), hooks);
}
