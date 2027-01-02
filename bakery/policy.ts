import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { abbreviateHome, expandHome } from "../exts/backlog/repo.ts";

const policyPath = () => join(getAgentDir(), "bakery.json");
const defaultWorkers = 2;

export function ensurePolicyFile() {
	mkdirSync(getAgentDir(), { recursive: true });
	try {
		const defaults = { maxWorkers: defaultWorkers, repositories: {} };
		writeFileSync(policyPath(), JSON.stringify(defaults, null, "\t") + "\n", { flag: "wx", mode: 0o600 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}

export type Delivery = "local" | "pr";
export class MissingPolicy extends Error {}

function readConfig() {
	const path = policyPath();
	let config;
	try {
		config = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new Error(`Cannot read ${path}: ${error}`);
	}
	const repositories = config?.repositories;
	if (!repositories || typeof repositories !== "object" || Array.isArray(repositories)) {
		throw new Error(`Expected a repositories object in ${path}`);
	}
	return { config, path };
}

export function workerLimits() {
	const { config, path } = readConfig();
	function validate(limit: unknown, repo = "") {
		if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) {
			throw new Error(`Expected a positive integer maxWorkers in ${path}${repo && ` for ${repo}`}`);
		}
		return limit;
	}
	const repositories = new Map<string, number>();
	for (const repo of Object.keys(config.repositories)) {
		const limit = config.repositories[repo]?.maxWorkers;
		if (limit !== undefined) repositories.set(expandHome(repo), validate(limit, repo));
	}
	const { maxWorkers = defaultWorkers } = config;
	return { global: validate(maxWorkers), repositories };
}

function lookup(repo: string) {
	// The backlog already supplies the repository label. Never follow a checkout's remotes for authority.
	const absolute = expandHome(repo);
	if (!isAbsolute(absolute)) throw new Error(`Expected an absolute repository path: ${repo}`);
	const { config, path } = readConfig();
	const keys = [...new Set([absolute, abbreviateHome(absolute)])].filter(key => Object.hasOwn(config.repositories, key));
	if (keys.length > 1) throw new Error(`Ambiguous delivery policy for ${repo} in ${path}`);
	return { config, key: keys[0], path };
}

export function addPolicy(repo: string, delivery: Delivery) {
	const { config, key, path } = lookup(repo);
	if (key) throw new Error(`Delivery policy already exists for ${repo}`);
	config.repositories[repo] = { delivery };
	const target = realpathSync(path);
	const temp = `${target}.${randomUUID()}`;
	try {
		writeFileSync(temp, JSON.stringify(config, null, "\t") + "\n", { flag: "wx", mode: 0o600 });
		renameSync(temp, target);
	} finally {
		rmSync(temp, { force: true });
	}
}

export function policy(repo: string): Delivery {
	return repositoryPolicy(repo).delivery;
}

export function repositoryPolicy(repo: string) {
	const { config, key, path } = lookup(repo);
	if (!key) throw new MissingPolicy(`Missing delivery policy for ${repo} in ${path}`);
	const delivery: unknown = config.repositories[key]?.delivery;
	if (delivery !== "local" && delivery !== "pr") throw new Error(`Expected delivery "local" or "pr" for ${repo} in ${path}`);
	const supervision: unknown = config.repositories[key].supervision;
	if (supervision !== undefined && supervision !== "supervised" && supervision !== "autonomous") {
		throw new Error(`Expected supervision "supervised" or "autonomous" for ${repo} in ${path}`);
	}
	return { delivery, supervision } as const;
}

const run = promisify(execFile);

export async function defaultBranch(repo: string, signal?: AbortSignal): Promise<string> {
	return (await defaultBranchInfo(repo, signal)).branch;
}

export async function defaultBranchInfo(repo: string, signal?: AbortSignal): Promise<{ branch: string; trackingRef?: string }> {
	const timeout = AbortSignal.timeout(15_000);
	const options = {
		cwd: expandHome(repo), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "false", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" },
	};
	const git = async (...args: string[]) => (await run("git", args, options)).stdout.trim();
	const remotes = (await git("remote")).split("\n");
	const remote = remotes.includes("origin") ? "origin" : remotes.sort()[0];
	if (!remote) {
		const branch = await git("branch", "--show-current");
		if (branch === "main" || branch === "master") return { branch };
	} else {
		const prefix = `refs/remotes/${remote}/`;
		const head = await git("symbolic-ref", "--quiet", `${prefix}HEAD`).catch(error => {
			if (error.code !== 1) throw error;
			return "";
		});
		if (head.startsWith(prefix)) return { branch: head.slice(prefix.length), trackingRef: head };
		const advertised = await git("ls-remote", "--symref", "--", remote, "HEAD");
		const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(advertised)?.[1];
		if (branch) return { branch, trackingRef: prefix + branch };
	}
	throw new Error(`Cannot determine default branch for ${repo}`);
}
