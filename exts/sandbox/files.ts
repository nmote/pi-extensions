import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { constants as osConstants, homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	getAgentDir,
	getPackageDir,
	type AgentToolResult,
	type ExtensionAPI,
	type ToolDefinition,
	type ToolRenderers,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { TSchema } from "typebox";
import type { Launch, SandboxAccess } from "./access.ts";

const HELPER_PATH = fileURLToPath(new URL("./file-helper.mjs", import.meta.url));
// Keep in sync with file-helper.mjs.
const RESULT_SENTINEL = "__PI_SANDBOX_HELPER_RESULT__";
const OUTPUT_TAIL = 4_096;

type HelperRequest = {
	packageDir: string;
	tool: string;
	cwd: string;
	args: Record<string, unknown>;
	autoResizeImages: boolean;
	model?: { id: string; input: string[] };
};

type HelperResponse =
	| { ok: true; result: { content: AgentToolResult["content"]; details: unknown; structuredContent: unknown; isError: boolean } }
	| { ok: false; error: string };

function quoteShellArg(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Fixed quoted helper command line; tool arguments travel on stdin, never in the command string. */
function helperCommand(): string {
	return [process.execPath, HELPER_PATH].map(quoteShellArg).join(" ");
}

/** Exact helper-side executables the launch needs to read: the interpreter, the helper, managed rg/fd. */
function launchReadRoots(): string[] {
	const bin = join(getAgentDir(), "bin");
	const managed = ["rg", "fd"].map((name) => join(bin, name)).filter((path) => existsSync(path));
	const modules = dirname(dirname(getPackageDir()));
	// npm can hoist Pi's tool dependencies beside the scoped package.
	const installation = basename(modules) === "node_modules" ? modules : getPackageDir();
	return [process.execPath, HELPER_PATH, installation, ...managed];
}

function queueKey(cwd: string, path: unknown): string {
	const value = typeof path === "string" ? path : "";
	if (value === "~" || value.startsWith("~/")) return resolve(join(homedir(), value.slice(1)));
	return resolve(cwd, value);
}

function parseHelperResponse(stdout: string): HelperResponse | undefined {
	const marker = `\n${RESULT_SENTINEL}\n`;
	const at = stdout.lastIndexOf(marker);
	if (at === -1) return undefined;
	try {
		return JSON.parse(stdout.slice(at + marker.length).trim()) as HelperResponse;
	} catch {
		return undefined;
	}
}

/** Only attributable sandbox denials get a guidance hint; plain missing files pass through. */
function helperFailure(tool: string, error: string, fallback: string): Error {
	if (/EACCES|EPERM|permission denied|operation not permitted/i.test(error)) {
		return new Error(`Sandboxed ${tool} denied: ${error}. Ask the user to update sandbox guidance if this should be allowed.`);
	}
	return new Error(`Sandboxed ${tool} failed: ${error || fallback}`);
}

async function prepareLaunch(sandbox: SandboxAccess, toolName: string, cwd: string): Promise<Launch> {
	try {
		return await sandbox.prepare(cwd, helperCommand(), { shell: "/bin/sh", readRoots: launchReadRoots() });
	} catch (error) {
		throw new Error(`Sandbox unavailable; refusing ${toolName} call: ${error instanceof Error ? error.message : String(error)}`);
	}
}

async function runHelper<TDetails>(launch: Launch, request: HelperRequest, signal: AbortSignal | undefined): Promise<AgentToolResult<TDetails>> {
	if (signal?.aborted) throw new Error("Operation aborted");
	const child = spawn("/bin/sh", ["-c", launch.command], {
		cwd: request.cwd,
		env: { ...process.env, PI_OFFLINE: "1" },
		shell: false,
		stdio: ["pipe", "pipe", "pipe"],
		detached: process.platform !== "win32",
	});
	let stdout = "";
	let stderr = "";
	child.stdout?.setEncoding("utf8");
	child.stderr?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
	child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
	const killTree = () => {
		if (!child.pid) return;
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			child.kill("SIGKILL");
		}
	};
	if (signal) {
		if (signal.aborted) killTree();
		else signal.addEventListener("abort", killTree, { once: true });
	}
	const closed = new Promise<number>((resolve) => {
		child.once("close", (code, signalCode) => resolve(code ?? (signalCode ? 128 + (osConstants.signals[signalCode] ?? 0) : 1)));
		child.once("error", () => resolve(1));
	});
	try {
		child.stdin?.on("error", () => {});
		child.stdin?.end(`${JSON.stringify(request)}\n`);
		const code = await closed;
		if (signal?.aborted) throw new Error("Operation aborted");
		const response = parseHelperResponse(stdout);
		if (!response) throw helperFailure(request.tool, "", `helper exited ${code}: ${stderr.slice(-OUTPUT_TAIL) || stdout.slice(-OUTPUT_TAIL)}`);
		if (!response.ok) throw helperFailure(request.tool, response.error, `helper exited ${code}`);
		const { result } = response;
		return {
			content: result.content,
			details: (result.details ?? undefined) as TDetails,
			...(result.structuredContent != null ? { structuredContent: result.structuredContent } : {}),
			...(result.isError ? { isError: true } : {}),
		} as AgentToolResult<TDetails>;
	} finally {
		if (signal) signal.removeEventListener("abort", killTree);
	}
}

type NativeFactory<TParams extends TSchema, TDetails, TState> = (cwd: string, autoResizeImages: boolean) => ToolDefinition<TParams, TDetails, TState>;

function overrideFileTool<TParams extends TSchema, TDetails, TState>(
	pi: ExtensionAPI,
	sandbox: SandboxAccess,
	makeNative: NativeFactory<TParams, TDetails, TState>,
	options: { mutates?: boolean },
): void {
	const base = makeNative(process.cwd(), true);
	pi.registerTool({
		...base,
		defaultActive: false,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const cwd = ctx?.cwd ?? process.cwd();
			const autoResizeImages = pi.getSettings().images?.autoResize ?? true;
			const launch = await prepareLaunch(sandbox, base.name, cwd);
			try {
				if (!launch.sandboxed) {
					await launch.authorize();
					// Native write/edit already hold Pi's mutation queue.
					return await makeNative(cwd, autoResizeImages).execute(toolCallId, params, signal, onUpdate, ctx);
				}
				const helperRun = async () => {
					await launch.authorize();
					return runHelper<TDetails>(launch, {
						packageDir: getPackageDir(),
						tool: base.name,
						cwd,
						args: params as unknown as Record<string, unknown>,
						autoResizeImages,
						...(ctx?.model ? { model: { id: ctx.model.id, input: ctx.model.input } } : {}),
					}, signal);
				};
				return options.mutates
					? await withFileMutationQueue(queueKey(cwd, (params as { path?: unknown }).path), helperRun)
					: await helperRun();
			} finally {
				launch.release();
			}
		},
	});
}

type RenderCall = NonNullable<ToolRenderers["renderCall"]>;

// When sandboxed, the edit call view shows arguments only; the pre-execution
// preview read stays with the native renderer when preview is allowed.
export function registerEditRenderer(pi: ExtensionAPI, sandbox: SandboxAccess): void {
	pi.registerToolRenderer((toolName, next) => {
		if (toolName !== "edit" || sandbox.nativePreview()) return next();
		const base = next();
		const renderCall: RenderCall = (args, theme, _context) => {
			const record = args as { path?: unknown; file_path?: unknown; edits?: unknown; oldText?: unknown } | undefined;
			const path = typeof record?.path === "string" ? record.path
				: typeof record?.file_path === "string" ? record.file_path : "…";
			const count = Array.isArray(record?.edits) ? record.edits.length : typeof record?.oldText === "string" ? 1 : 0;
			const suffix = count > 0 ? ` (${count} edit${count === 1 ? "" : "s"})` : "";
			return new Text(`${theme.fg("toolTitle", theme.bold("edit"))} ${path}${suffix}`, 0, 0);
		};
		return { ...base, renderCall };
	});
}

export function registerFileTools(pi: ExtensionAPI, sandbox: SandboxAccess): void {
	overrideFileTool(pi, sandbox, (cwd, autoResizeImages) => createReadToolDefinition(cwd, { autoResizeImages }), {});
	overrideFileTool(pi, sandbox, (cwd) => createWriteToolDefinition(cwd), { mutates: true });
	overrideFileTool(pi, sandbox, (cwd) => createEditToolDefinition(cwd), { mutates: true });
	overrideFileTool(pi, sandbox, (cwd) => createLsToolDefinition(cwd), {});
	overrideFileTool(pi, sandbox, (cwd) => createFindToolDefinition(cwd), {});
	overrideFileTool(pi, sandbox, (cwd) => createGrepToolDefinition(cwd), {});
}
