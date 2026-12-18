import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

/** Shared by tool processes, not Pi's own temporary files. */
export function toolTempDir(host = tmpdir()): string {
	const parent = basename(host) === "pi" ? dirname(host) : host;
	const path = join(realpathSync.native(parent), "pi");
	try {
		mkdirSync(path, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const stat = lstatSync(path);
	if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
		throw new Error(`Expected a private, user-owned temporary directory: ${path}`);
	}
	return path;
}
