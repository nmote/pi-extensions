import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const directory = () => join(getAgentDir(), "bakery");

export function recordGroup(pid: number, kind: "worker" | "bash"): string {
	const path = join(directory(), kind === "worker" ? "worker.pid" : `bash-${pid}.pid`);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, String(pid), { flag: "wx", mode: 0o600 });
	return path;
}

// Shell exit and closed pipes do not imply that the whole group has exited.
export function pruneGroup(path: string): number | undefined {
	const pid = Number(readFileSync(path, "utf8"));
	if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`Invalid process group in ${path}`);
	try {
		process.kill(-pid, 0);
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "EPERM") return pid;
		if (code !== "ESRCH") throw error;
		unlinkSync(path);
		return;
	}
	return pid;
}

export async function assertNoSurvivors(): Promise<void> {
	const dir = directory();
	let files: string[];
	try {
		files = readdirSync(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	// Only sweep Bash markers when Pi and its subagents can no longer launch jobs.
	if (files.includes("worker.pid")) {
		const path = join(dir, "worker.pid");
		const pid = pruneGroup(path);
		if (pid) throw new Error(`Bakery worker group ${pid} is still running. Inspect it before restarting (${path}).`);
		files = readdirSync(dir);
	}
	let jobs = files.filter(name => /^bash-\d+\.pid$/.test(name)).map(name => join(dir, name));
	for (let i = 0; ; i++) {
		jobs = jobs.filter(pruneGroup);
		if (!jobs.length) return;
		// Killed descendants may still be awaiting reaping.
		if (i === 10) throw new Error(`Bakery Bash group still running. Inspect before restarting: ${jobs.join(", ")}`);
		await delay(50);
	}
}
