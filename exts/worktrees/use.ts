import { execFileSync } from "node:child_process";
import { readdirSync, readlinkSync, statSync } from "node:fs";
import { sep } from "node:path";

export function inUse(path: string) {
	const inside = (cwd: string) => cwd === path || cwd.startsWith(path + sep);
	if (process.platform === "darwin") {
		const output = execFileSync("lsof", ["-nP", "-a", "-u", String(process.getuid!()), "-d", "cwd", "-F0pn"],
			{ encoding: "utf8", timeout: 10_000 });
		if (!output.includes(`p${process.pid}\0`)) throw new Error("cannot verify active checkouts");
		return output.split("\0").some(field => field.startsWith("n") && inside(field.slice(1)));
	}
	return readdirSync("/proc").some(pid => {
		if (!/^\d+$/.test(pid)) return false;
		try {
			return statSync(`/proc/${pid}`).uid === process.getuid!() && inside(readlinkSync(`/proc/${pid}/cwd`));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return false;
		}
	});
}
