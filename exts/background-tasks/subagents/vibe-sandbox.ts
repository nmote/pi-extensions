import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { realPathOf } from "../../auto-approve/realpath.ts";
import type { Launch, SandboxAccess } from "../../sandbox/access.ts";

export type { Launch, SandboxAccess };

/** prepare/authorize refusal; surfaces as a visible policy failure, never a silent native run. */
export class SandboxLaunchRefused extends Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "SandboxLaunchRefused";
	}
}

/** POSIX single-quote quoting; inputs are resolved trusted paths, not user text. */
export function quoteShellArg(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Trusted quoted command line handed to SandboxAccess.prepare. */
export function buildLaunchCommand(command: string, args: string[] = []): string {
	return [command, ...args].map(quoteShellArg).join(" ");
}

/** Absolute path of the supervisor MCP helper. */
export function supervisorHelperPath(): string {
	return fileURLToPath(new URL("./supervisor-mcp.mjs", import.meta.url));
}

// Follow the venv's interpreter link, not an arbitrary prefix named in pyvenv.cfg.
function installationReads(command: string): string[] {
	const bin = dirname(command);
	const venv = dirname(bin);
	if (basename(bin) !== "bin" || !existsSync(join(venv, "pyvenv.cfg"))) return [command];
	const link = join(bin, "python");
	const python = realpathSync(link);
	const prefix = dirname(dirname(python));
	if (!/^(?:cpython|pypy)-\d/.test(basename(prefix)) || basename(dirname(python)) !== "bin") return [venv, python];
	// Seatbelt checks uv's version alias as well as the patch-specific installation.
	if (lstatSync(link).isSymbolicLink()) {
		const alias = dirname(dirname(resolve(bin, readlinkSync(link))));
		if (alias !== prefix && realpathSync(alias) === prefix) return [venv, alias, prefix];
	}
	return [venv, prefix];
}

export interface VibeLaunchRootsInput {
	/** Resolved vibe-acp executable. */
	command: string;
	/** Resolved shared skill roots forwarded to Vibe via VIBE_SKILL_PATHS. */
	sharedSkillRoots: string[];
	/** Supervisor MCP control socket, when this launch registers one. */
	socketPath?: string;
	/** Absolute path of the supervisor MCP helper. */
	mcpHelperPath: string;
	homeDir?: string;
	execPath?: string;
}

/**
 * Filesystem roots for a wrapped Vibe launch. Writable: ~/.vibe and the
 * supervisor socket. Readable: the Vibe installation (uv venv plus its base
 * interpreter tree when detected, otherwise the exact executable), the
 * runtime interpreter, the supervisor helper, and shared skill roots.
 */
export function vibeLaunchRoots(input: VibeLaunchRootsInput): { readRoots: string[]; writeRoots: string[] } {
	const homeDir = input.homeDir ?? homedir();
	const execPath = input.execPath ?? process.execPath;
	const resolveReal = (path: string) => realPathOf(resolve(path)) ?? resolve(path);
	const readRoots = [...new Set([
		...input.sharedSkillRoots.map(resolveReal),
		resolve(input.command),
		...installationReads(resolveReal(input.command)),
		resolveReal(input.mcpHelperPath),
		resolveReal(execPath),
	])];
	const writeRoots = [...new Set([
		join(homeDir, ".vibe"),
		...(input.socketPath ? [resolveReal(input.socketPath)] : []),
	])];
	return { readRoots, writeRoots };
}
