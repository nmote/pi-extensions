import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SandboxConfig } from "./config.ts";
import type { Roots } from "./policy.ts";

export function denialNote({ deniedPaths }: Launch): string {
	if (!deniedPaths) return "";
	const paths = deniedPaths.length ? ` Paths: ${JSON.stringify(deniedPaths)}.` : "";
	const next = process.env.BAKERY_ID ? "Report the blocker; evaluator guidance cannot grant filesystem access." : "If access is needed, ask the user to review /auto guidance.";
	return `Sandbox: a filesystem operation was denied during this call.${paths} ${next}`;
}

export interface Launch {
	/** Empty when the OS reported a denial without a path. */
	readonly deniedPaths?: readonly string[];
	command: string;
	sandboxed: boolean;
	generation: string;
	authorize(): Promise<void>;
	release(): void;
}

export interface SandboxAccess {
	nativePreview(): boolean;
	generation(): Promise<string>;
	prepare(cwd: string, command: string, options?: Partial<Roots> & { shell?: string }): Promise<Launch>;
}

export interface Snapshot {
	generation: string;
	cwd: string;
	policy: { auto: Roots; config: SandboxConfig; grants: Roots; runtime: Roots; backlog: string; sharedGit?: string } | null;
}

export interface Supervisor extends SandboxAccess {
	snapshot(cwd: string): Snapshot;
}

export const SANDBOX_CHANNEL = "sandbox:supervisor";

export function supervisor(pi: ExtensionAPI): Supervisor {
	let service: Supervisor | undefined;
	pi.events.emit(SANDBOX_CHANNEL, (value: Supervisor) => { service = value; });
	if (!service) throw new Error("Sandbox policy unavailable. Load auto-approve and background-tasks together.");
	return service;
}
