import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { BacklogStore } from "../backlog/store.ts";

const runs = (store: BacklogStore) => resolve(store.dir, ".bakery", "runs");

function entries(path: string): string[] {
	try { return readdirSync(path); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

function alive(pid: number): boolean {
	try { process.kill(pid, 0); }
	catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ESRCH") return false;
		if (code !== "EPERM") throw error;
	}
	return true;
}

export async function acquireScheduler(store: BacklogStore): Promise<() => Promise<void>> {
	const dir = join(store.dir, ".bakery");
	const path = join(dir, "scheduler.json");
	const owner = JSON.stringify({ host: hostname(), pid: process.pid });
	await store.withLock(async () => {
		mkdirSync(runs(store), { recursive: true });
		if (entries(dir).includes("scheduler.json")) {
			const { host, pid } = JSON.parse(readFileSync(path, "utf8"));
			if (host !== hostname() || !Number.isSafeInteger(pid) || pid < 1 || alive(pid)) {
				throw new Error(`Bakery scheduler ${pid} on ${host} may still be running. Inspect ${path} before restarting.`);
			}
			unlinkSync(path);
		}
		writeFileSync(path, owner, { flag: "wx", mode: 0o600 });
	});
	let released = false;
	const release = () => store.withLock(async () => {
		if (released) return;
		if (readFileSync(path, "utf8") !== owner) throw new Error(`Bakery scheduler ownership changed: ${path}`);
		unlinkSync(path);
		released = true;
	});
	try {
		await checkGroups(join(getAgentDir(), "bakery"));
		for (const name of entries(runs(store))) await finishRun(join(runs(store), name));
		return release;
	} catch (error) {
		await release();
		throw error;
	}
}

// A worker checking a proposed wait cannot infer active runs or error holds
// from backlog items. Only the scheduler writes this per-process snapshot.
export function publishActivity(store: BacklogStore, active: string[], failed: string[]) {
	const path = join(store.dir, ".bakery", "activity.json");
	const temp = `${path}.${randomUUID()}`;
	writeFileSync(temp, JSON.stringify({ active, failed }), { flag: "wx", mode: 0o600 });
	renameSync(temp, path);
}

export function schedulerActivity(store: BacklogStore): { active: string[]; failed: string[] } {
	if (!process.env.BAKERY_RUN_DIR) return { active: [], failed: [] };
	return JSON.parse(readFileSync(join(store.dir, ".bakery", "activity.json"), "utf8"));
}

export async function assertTaskStopped(store: BacklogStore, id: string): Promise<void> {
	for (const name of entries(runs(store))) {
		if (name.startsWith(`${id}-`)) await finishRun(join(runs(store), name));
	}
}

export function beginRun(store: BacklogStore, id: string): string {
	const dir = join(runs(store), `${id}-${randomUUID()}.${hostname()}`);
	mkdirSync(dir, { mode: 0o700 });
	return dir;
}

// The hold belongs to this run, even if scheduling resumes during wind-down.
export function pauseRun(dir: string) {
	writeFileSync(join(dir, "paused"), "", { mode: 0o600 });
}

export function runPaused(dir = process.env.BAKERY_RUN_DIR) {
	return !!dir && entries(dir).includes("paused");
}

export function recordGroup(pid: number, kind: "worker" | "bash", dir = process.env.BAKERY_RUN_DIR): string {
	if (!dir) throw new Error("Missing Bakery run directory");
	const path = join(dir, kind === "worker" ? "worker.pid" : `bash-${pid}.pid`);
	writeFileSync(path, String(pid), { flag: "wx", mode: 0o600 });
	return path;
}

// Shell exit and closed pipes do not imply that the whole group has exited.
export function pruneGroup(path: string): number | undefined {
	const pid = Number(readFileSync(path, "utf8"));
	if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`Invalid process group in ${path}`);
	if (alive(-pid)) return pid;
	unlinkSync(path);
}

async function checkGroups(dir: string): Promise<void> {
	// Only sweep Bash markers when Pi and its subagents can no longer launch jobs.
	if (entries(dir).includes("worker.pid")) {
		const path = join(dir, "worker.pid");
		const pid = pruneGroup(path);
		if (pid) throw new Error(`Bakery worker group ${pid} is still running. Inspect it before restarting (${path}).`);
	}
	let jobs = entries(dir).filter(name => /^bash-\d+\.pid$/.test(name)).map(name => join(dir, name));
	for (let i = 0; ; i++) {
		jobs = jobs.filter(pruneGroup);
		if (!jobs.length) return;
		// Killed descendants may still be awaiting reaping.
		if (i === 10) throw new Error(`Bakery Bash group still running. Inspect before restarting: ${jobs.join(", ")}`);
		await delay(50);
	}
}

export async function finishRun(dir: string): Promise<void> {
	// A surviving group can outlive even a clean scheduler shutdown.
	const name = basename(dir);
	if (name.slice(name.indexOf(".") + 1) !== hostname()) throw new Error(`Cannot check Bakery groups on another host: ${dir}`);
	await checkGroups(dir);
	if (runPaused(dir)) unlinkSync(join(dir, "paused"));
	rmdirSync(dir);
}
