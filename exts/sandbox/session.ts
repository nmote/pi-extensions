import { workerId } from "../backlog/task.ts";
import { backlogDir } from "../backlog/store.ts";
import { complete } from "../shared/completions.ts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	getAgentDir, getPackageDir, SettingsManager, type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { sandboxTitle, SUBAGENT_TOKEN_ENV } from "../shared/subagent-protocol.ts";
import { SANDBOX_CHANNEL, type Launch, type Snapshot, type Supervisor } from "./access.ts";
import { loadSandboxConfig } from "./config.ts";
import { buildPolicy, validatePolicy, type Policy, type Roots } from "./policy.ts";
import { SandboxRuntime, type Wrapper } from "./runtime.ts";
import { toolTempDir } from "./temp.ts";
import { linkedWorktree } from "./worktree.ts";

const empty: Roots = { readRoots: [], writeRoots: [] };
const overrideEntry = "sandbox-override";
const covered = new Set(["bash", "read", "write", "edit", "find", "grep", "ls"]);
const owner = fileURLToPath(new URL("../background-tasks/index.ts", import.meta.url));

function trustedReads(pi: ExtensionAPI, cwd: string): string[] {
	const dir = getAgentDir();
	const paths = new Set([join(dir, "bin"), join(dir, "install"), getPackageDir(), join(dir, "skills"), join(homedir(), ".agents/skills")]);
	const settings = SettingsManager.create(cwd, dir, { projectTrusted: false }).getGlobalSettings();
	for (const path of settings.skills ?? []) {
		if (!path || /^[!+-]|[*?]/.test(path)) continue;
		paths.add(resolve(dir, path.startsWith("~/") ? join(homedir(), path.slice(2)) : path));
	}
	for (const { sourceInfo, source } of pi.getCommands()) {
		if (source !== "skill" || sourceInfo.scope !== "user") continue;
		const path = sourceInfo.path;
		if (basename(path) === "SKILL.md") paths.add(dirname(path));
	}
	return [...paths].filter(existsSync).map(path => realpathSync(path));
}

function changed(): never {
	throw new Error("Sandbox policy changed before launch. Retry the tool call.");
}

export class SandboxSession implements Supervisor {
	private readonly token = process.env[SUBAGENT_TOKEN_ENV];
	private ctx?: ExtensionContext;
	private inputs?: NonNullable<Snapshot["policy"]>;
	private base?: Policy;
	private worktree?: ReturnType<typeof linkedWorktree>;
	private runtime?: SandboxRuntime;
	private ready?: Promise<void>;
	private error?: string;
	private state: "disabled" | "starting" | "ready" | "failed" = "failed";
	private revision = randomUUID();

	constructor(private readonly pi: ExtensionAPI) {
		pi.events.on(SANDBOX_CHANNEL, respond => (respond as (sandbox: Supervisor) => void)(this));
	}

	get enabled(): boolean { return this.state !== "disabled"; }
	get generationId(): string { return this.revision; }
	nativePreview(): boolean { return !!this.ctx && !this.token && !this.enabled; }

	coverageError(tool?: string): string | undefined {
		if (!this.enabled || (tool && !covered.has(tool))) return;
		for (const { name, sourceInfo } of this.pi.getAllTools()) {
			if (!covered.has(name) || (tool && tool !== name)) continue;
			if (!sourceInfo?.path || !existsSync(sourceInfo.path) || realpathSync(sourceInfo.path) !== realpathSync(owner)) {
				return `Sandbox cannot enforce ${name}. Load auto-approve and background-tasks together without conflicting overrides.`;
			}
		}
	}

	start(ctx: ExtensionContext, auto: Roots, grants = empty): void {
		this.stop();
		this.ctx = ctx;
		if (this.token) return; // Managed children consult their parent on every launch.
		try {
			const config = loadSandboxConfig();
			this.inputs = { config, backlog: backlogDir(), auto: { readRoots: auto.readRoots, writeRoots: auto.writeRoots }, grants, runtime: empty };
			const override = ctx.sessionManager.getEntries().slice().reverse().find(e => e.type === "custom" && e.customType === overrideEntry);
			const data = override?.type === "custom" ? override.data as { session?: string; enabled?: boolean } : undefined;
			const enabled = !workerId() && data && data.session === ctx.sessionManager.getSessionId() && typeof data.enabled === "boolean" ? data.enabled : config.enabled;
			this.activate(enabled);
		} catch (e) { this.fail(e); }
	}

	async checkReady(): Promise<void> {
		const mismatch = this.coverageError();
		if (mismatch) throw new Error(mismatch);
		if (this.token) return;
		await this.ready;
		this.snapshot(this.ctx!.cwd);
	}

	stop(): void {
		this.revision = randomUUID();
		this.runtime?.close();
		this.runtime = this.ready = this.ctx = this.inputs = this.base = this.worktree = undefined;
		this.state = "failed";
	}

	private fail(e: unknown): void {
		this.state = "failed";
		this.error = `Sandbox unavailable: ${e instanceof Error ? e.message : String(e)}`;
		this.ctx?.ui.notify(this.error, "error");
	}

	private activate(enabled: boolean): void {
		this.revision = randomUUID();
		this.base = undefined;
		this.error = undefined;
		if (!enabled) {
			this.state = "disabled";
			this.runtime?.close();
			this.runtime = this.ready = undefined;
			return;
		}
		const revision = this.revision;
		const cwd = this.ctx!.cwd;
		this.state = "starting";
		try {
			if (!this.inputs) throw new Error("Invalid configuration; correct it and reload");
			const mismatch = this.coverageError();
			if (mismatch) throw new Error(mismatch);
			if (process.platform === "darwin" && !("sharedGit" in this.inputs)) {
				this.worktree = linkedWorktree(cwd);
				this.inputs.sharedGit = this.worktree?.common;
			}
			this.inputs.runtime = { readRoots: trustedReads(this.pi, cwd), writeRoots: [toolTempDir()] };
			this.base = buildPolicy({ cwd, ...this.inputs });
			this.runtime ??= new SandboxRuntime();
			this.ready = this.runtime.start(cwd).then(() => {
				if (this.revision === revision) this.state = "ready";
			}, e => { if (this.revision === revision) this.fail(e); });
		} catch (e) { this.fail(e); }
	}

	setGrants(grants = empty): void {
		if (!this.inputs) return;
		this.inputs.grants = grants;
		this.activate(this.enabled);
	}

	registerCommand(onEnable: (ctx: ExtensionContext) => Promise<void>): void {
		if (this.token) return;
		this.pi.registerCommand("sandbox", {
			getArgumentCompletions: prefix => complete(prefix, ["on", "off", ["show", "Show sandbox status"]]),
			description: "Filesystem sandbox: /sandbox [on|off|show]",
			handler: async (args, ctx) => {
				let action = args.trim();
				if (!action && ctx.hasUI) {
					const choice = await ctx.ui.select(`Sandbox: ${this.state}`, [this.enabled ? "off" : "on", "show"]);
					if (!choice) return;
					action = choice;
				}
				if (action === "on" || action === "off") {
					const enabled = action === "on";
					if (enabled !== this.enabled || this.state === "failed") {
						this.pi.appendEntry(overrideEntry, { session: ctx.sessionManager.getSessionId(), enabled });
						this.activate(enabled);
						if (enabled && this.inputs) await onEnable(ctx);
					}
				} else if (action && action !== "show") return ctx.ui.notify("Usage: /sandbox [on|off|show]", "warning");
				const lines = [action === "on" && this.state === "starting"
					? "Sandbox enabled."
					: `Sandbox: ${this.state}`];
				if (this.error) lines.push(this.error);
				if (action === "show" && this.base) {
					lines.push(JSON.stringify(this.base.provenance, null, 2), "SRT adds device/temp access and mandatory write restrictions. Networking and environment unrestricted.");
				}
				ctx.ui.notify(lines.join("\n"), "info");
			},
		});
	}

	snapshot(cwd: string): Snapshot {
		if (this.token || !this.ctx || this.state === "failed") throw new Error(this.error ?? "Sandbox policy unavailable");
		if (!this.enabled) return { generation: this.revision, cwd, policy: null };
		if (!this.base || !this.inputs) throw new Error("No sandbox policy");
		validatePolicy(this.base);
		if (this.worktree && !isDeepStrictEqual(this.worktree, linkedWorktree(this.ctx.cwd))) {
			throw new Error("Sandbox worktree changed. Reload to review the policy.");
		}
		const policy = structuredClone(this.inputs);
		if (cwd !== this.ctx.cwd) policy.runtime.writeRoots.push(this.ctx.cwd, cwd);
		return { generation: this.revision, cwd: this.ctx.cwd, policy };
	}

	private async current(cwd: string): Promise<Snapshot> {
		if (!this.token) return this.snapshot(cwd);
		const ctx = this.ctx;
		if (!ctx || ctx.mode !== "rpc" || cwd !== ctx.cwd) throw new Error("Sandbox supervisor unavailable");
		const value = await ctx.ui.input(sandboxTitle(this.token), "", { timeout: 15_000 });
		const reply = JSON.parse(value || "null");
		if (ctx !== this.ctx || !reply || typeof reply.generation !== "string" || typeof reply.cwd !== "string" ||
			(reply.policy !== null && (!reply.policy?.config || !reply.policy.backlog))) throw new Error("Missing supervisor sandbox policy");
		return reply;
	}

	async generation(): Promise<string> { return (await this.current(this.ctx!.cwd)).generation; }

	async prepare(cwd: string, command: string, options: Partial<Roots> & { shell?: string } = {}): Promise<Launch> {
		const { generation, policy, cwd: baseCwd } = await this.current(cwd);
		let wrapped: Wrapper | undefined;
		let compiled: Policy | undefined;
		if (policy) {
			await this.ready;
			if (this.error) throw new Error(this.error);
			if (!this.token && (this.state !== "ready" || generation !== this.revision)) changed();
			policy.runtime.readRoots.push(...options.readRoots ?? []);
			policy.runtime.writeRoots.push(...options.writeRoots ?? []);
			compiled = buildPolicy({ cwd: baseCwd, ...policy });
			validatePolicy(compiled);
			this.runtime ??= new SandboxRuntime();
			const runtime = this.runtime;
			try {
				wrapped = await runtime.wrap(cwd, compiled.filesystem, command, options.shell);
			} catch (error) {
				if (this.runtime === runtime && !this.token) this.fail(error);
				throw error;
			}
		}
		return {
			command: wrapped?.command ?? command, generation, sandboxed: !!wrapped,
			get deniedPaths() { return wrapped?.deniedPaths; },
			authorize: async () => {
				if (compiled) {
					validatePolicy(compiled);
					if (!this.runtime) changed();
					await this.runtime.start(cwd);
				}
				if ((await this.current(cwd)).generation !== generation) changed();
			},
			release: () => wrapped?.release(),
		};
	}
}
