import { readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { backlogDir } from "../backlog/store.ts";
import { realPathOf } from "./realpath.ts";

// Pi's edit probes alternate spellings; write uses only the requested spelling.
function candidates(path: string, edit: boolean): string[] {
	const value = path.startsWith("file://") ? fileURLToPath(path) : path;
	if (!edit) return [value];
	const plain = value.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
	return [...new Set([value, plain].flatMap(name => {
		const decomposed = name.normalize("NFD");
		return [name, name.replace(/ (AM|PM)\./gi, "\u202F$1."), decomposed,
			name.replace(/'/g, "’"), decomposed.replace(/'/g, "’")];
	}))];
}

function key(path: string): string {
	const normalized = process.platform === "darwin"
		? path.replace(/^\/System\/Volumes\/Data(?=\/|$)/i, "").normalize("NFD").toLowerCase()
		: path;
	return normalized.endsWith("/") ? normalized : `${normalized}/`;
}

/** A write through a dangling leaf can create the link target. */
function writeTarget(path: string) {
	const real = realPathOf(path);
	if (real) return real;
	const link = readlinkSync(path);
	const target = isAbsolute(link) ? link : `${dirname(path)}/${link}`;
	return realPathOf(join(realpathSync.native(dirname(target)), basename(target)));
}

export function protectsBacklog(tool: string, input: Record<string, unknown>, cwd: string): boolean {
	if (tool !== "write" && tool !== "edit") return false;
	const root = backlogDir();
	const target = realPathOf(root);
	if (!target) return true;
	const roots = [key(root), key(target)];
	try {
		for (const path of new Set([input.path, input.file_path])) {
			if (typeof path !== "string") continue;
			for (const name of candidates(path, tool === "edit")) {
				const absolute = name === "~" ? homedir() : name.startsWith("~/") ? join(homedir(), name.slice(2)) : resolve(cwd, name);
				const real = writeTarget(absolute);
				if (!real) return true;
				if ([key(absolute), key(real)].some(form => roots.some(dir => form.startsWith(dir)))) return true;
			}
		}
	} catch {
		return true;
	}
	return false;
}
