import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AcpClient } from "./acp.ts";
import { resolveSubagentTask } from "./agents.ts";
import { buildLaunchCommand, quoteShellArg, SandboxLaunchRefused, supervisorHelperPath, vibeLaunchRoots, type SandboxAccess } from "./vibe-sandbox.ts";
import { probeVibeAliases, VibeRun } from "./vibe.ts";

let failures = 0;
function check(name: string, condition: boolean): void {
	if (condition) console.log(`  ok  ${name}`);
	else {
		failures++;
		console.error(`FAIL  ${name}`);
	}
}

const fixture = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
const invocation = { command: process.execPath, args: [fixture] };
const alias = "mistral-large-4-0";

interface FakeAccessOptions {
	sandboxed?: boolean;
	nativePreview?: boolean;
	generation?: () => string;
	failAuthorize?: string;
	/** Rewrites the launch command (e.g. to prove /bin/sh -c execution). */
	wrapCommand?: (original: string) => string;
	onPrepare?: (cwd: string, command: string, options?: { shell?: string; readRoots?: string[]; writeRoots?: string[] }) => void;
	onAuthorize?: () => Promise<void>;
}
function fakeAccess(options: FakeAccessOptions = {}) {
	const events: string[] = [];
	const access: SandboxAccess = {
		nativePreview: () => options.nativePreview ?? true,
		async prepare(cwd, command, prepareOptions) {
			events.push("prepare");
			options.onPrepare?.(cwd, command, prepareOptions);
			return {
				command: options.wrapCommand ? options.wrapCommand(command) : command,
				sandboxed: options.sandboxed ?? true,
				generation: options.generation?.() ?? "g1",
				async authorize() {
					events.push("authorize");
					await options.onAuthorize?.();
					if (options.failAuthorize) throw new Error(options.failAuthorize);
				},
				release() { events.push("release"); },
			};
		},
		async generation() { return options.generation?.() ?? "g1"; },
	};
	return { access, events };
}

// Quoting round-trips through a real shell without evaluating metacharacters.
{
	const quoted = buildLaunchCommand("/bin/echo", ["a b", "it's", "$(touch pwned)", "*"]);
	check("buildLaunchCommand single-quotes every argument", quoted === `'/bin/echo' 'a b' 'it'\\''s' '$(touch pwned)' '*'`);
	const result = spawnSync("/bin/sh", ["-c", quoted], { encoding: "utf8" });
	check("quoted command survives /bin/sh -c literally", result.status === 0
		&& result.stdout === "a b it's $(touch pwned) *\n");
	check("quoteShellArg escapes embedded single quotes", quoteShellArg("a'b") === `'a'\\''b'`);
}

// Runtime roots for a Vibe launch: ~/.vibe rw, supervisor socket, exact reads.
{
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-vibe-roots-")));
	try {
		const link = join(dir, "vibe-acp-link");
		symlinkSync(process.execPath, link);
		const skills = join(dir, "skills");
		mkdirSync(skills, { recursive: true });
		const roots = vibeLaunchRoots({
			command: link,
			sharedSkillRoots: [skills],
			socketPath: join(dir, "control.sock"),
			mcpHelperPath: supervisorHelperPath(),
			homeDir: join(dir, "home"),
			execPath: process.execPath,
		});
		check("write roots are ~/.vibe and the exact supervisor socket",
			roots.writeRoots.includes(join(dir, "home", ".vibe")) && roots.writeRoots.includes(join(dir, "control.sock"))
			&& roots.writeRoots.length === 2);
		check("read roots resolve symlinks to the real executable and include interpreter, helper and skills",
			roots.readRoots.includes(realpathSync(process.execPath))
			&& roots.readRoots.includes(realpathSync(supervisorHelperPath()))
			&& roots.readRoots.includes(realpathSync(skills))
			&& roots.readRoots.includes(link));
		check("no blanket bin-directory grants", !roots.readRoots.some((root) => root === "/bin" || root === "/usr/bin"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// uv links both the entry point and the interpreter installation.
{
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-uv-fixture-")));
	try {
		const pyPrefix = join(root, "python", "cpython-3.12.0");
		mkdirSync(join(pyPrefix, "bin"), { recursive: true });
		mkdirSync(join(pyPrefix, "lib", "python3.12"), { recursive: true });
		writeFileSync(join(pyPrefix, "bin", "python3.12"), "#!/bin/sh\n");
		const venv = join(root, "tools", "mistral-vibe");
		mkdirSync(join(venv, "bin"), { recursive: true });
		mkdirSync(join(venv, "lib", "python3.12", "site-packages", "vibe"), { recursive: true });
		writeFileSync(join(venv, "pyvenv.cfg"), `home = ${join(pyPrefix, "bin")}\nversion = 3.12.0\n`);
		const pyAlias = join(root, "python", "cpython-3.12");
		symlinkSync("cpython-3.12.0", pyAlias);
		symlinkSync(join(pyAlias, "bin", "python3.12"), join(venv, "bin", "python"));
		symlinkSync("python", join(venv, "bin", "python3"));
		const vibeAcp = join(venv, "bin", "vibe-acp");
		writeFileSync(vibeAcp, `#!${join(venv, "bin", "python3")}\n`);
		chmodSync(vibeAcp, 0o755);
		const binDir = join(root, "bin");
		mkdirSync(binDir);
		symlinkSync(vibeAcp, join(binDir, "vibe-acp"));

		const roots = vibeLaunchRoots({
			command: join(binDir, "vibe-acp"), sharedSkillRoots: [], mcpHelperPath: supervisorHelperPath(),
			homeDir: join(root, "home"), execPath: process.execPath,
		});
		check("uv entry point and interpreter retain both alias and target access",
			[join(binDir, "vibe-acp"), venv, pyAlias, pyPrefix].every(path => roots.readRoots.includes(path))
			&& !roots.readRoots.includes(join(root, "python")));
		check("uv derivation opens neither the PATH dir, /usr/local, nor the cwd",
			!roots.readRoots.includes(binDir) && !roots.readRoots.includes("/usr/local") && !roots.readRoots.includes(root));
		const plain = vibeLaunchRoots({ command: "/bin/sh", sharedSkillRoots: [], mcpHelperPath: supervisorHelperPath() });
		const expected = new Set(["/bin/sh", realpathSync("/bin/sh"), realpathSync(supervisorHelperPath()), realpathSync(process.execPath)]);
		check("a non-venv executable gets only its exact file, helper and interpreter",
			plain.readRoots.length === expected.size && plain.readRoots.every(path => expected.has(path)));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-vibe-sandbox-test-")));
const scenarioPath = join(cwd, "scenario.json");
const logPath = join(cwd, "log.jsonl");
const markerPath = join(cwd, "marker.txt");
process.env.FAKE_ACP_SCENARIO = scenarioPath;
process.env.FAKE_ACP_LOG = logPath;
process.env.PI_CODING_AGENT_DIR = cwd;
delete process.env.VIBE_SKILL_PATHS;
mkdirSync(join(cwd, "shared", "review"), { recursive: true });
writeFileSync(join(cwd, "shared", "review", "SKILL.md"), "---\nname: review\ndescription: Review\n---\nReview\n");
writeFileSync(join(cwd, "settings.json"), JSON.stringify({ skills: ["shared"] }));
const done = [
	{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } },
	{ stopReason: "end_turn" },
];
const scenario = (script: unknown[]) => {
	writeFileSync(scenarioPath, JSON.stringify({ script }));
	writeFileSync(logPath, "");
};
const rows = () => readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));

const timeout = setTimeout(() => {
	console.error("vibe sandbox test timed out");
	process.exit(1);
}, 30_000);

try {
	// Sandboxed launch: prepare -> authorize -> spawn via /bin/sh -c -> release on stop.
	scenario(done);
	{
		let prepared: { cwd: string; command: string; options?: { readRoots?: string[]; writeRoots?: string[] } } | undefined;
		const wrapped = fakeAccess({
			wrapCommand: (original) => `printf wrapped >> ${quoteShellArg(markerPath)}; exec ${original}`,
			onPrepare: (cwdArg, command, options) => { prepared = { cwd: cwdArg, command, options }; },
		});
		const client = new AcpClient({
			...invocation, cwd, env: { ...process.env }, handlers: {}, requestTimeoutMs: 5000, access: wrapped.access,
		});
		client.launchRoots = { readRoots: ["/shared/skills"], writeRoots: [join(homedir(), ".vibe")] };
		await client.start();
		check("sandboxed launch runs the wrapped command through /bin/sh -c", existsSync(markerPath)
			&& readFileSync(markerPath, "utf8") === "wrapped");
		check("prepare receives cwd, the trusted quoted command and the launch roots",
			prepared?.cwd === cwd && prepared.command === buildLaunchCommand(invocation.command, invocation.args)
			&& prepared.options?.readRoots?.[0] === "/shared/skills" && prepared.options?.writeRoots?.[0] === join(homedir(), ".vibe"));
		check("authorize runs before the process is up and the generation is exposed while running",
			wrapped.events.join(",") === "prepare,authorize" && client.launchGeneration === "g1");
		const session = await client.newSession({ cwd });
		check("ACP handshake works through the wrapped process", session.sessionId === "fake-vibe-session");
		check("no release while the process is alive", !wrapped.events.includes("release"));
		await client.stop();
		check("release fires exactly once on process exit and clears the generation",
			wrapped.events.filter((event) => event === "release").length === 1 && client.launchGeneration === undefined);
	}

	// A wrapped command that fails to exec: the process exits, then release fires once.
	{
		const { access, events } = fakeAccess({ wrapCommand: () => "exec /nonexistent-vibe-xyz" });
		const client = new AcpClient({ ...invocation, cwd, env: { ...process.env }, handlers: {}, requestTimeoutMs: 5000, access });
		let error: unknown;
		try { await client.start(); } catch (caught) { error = caught; }
		check("wrapped process exit releases the launch exactly once",
			error instanceof Error && events.filter((event) => event === "release").length === 1);
	}

	// Disabled policy: native dispatch, but authorize is still awaited before spawn.
	scenario(done);
	{
		const { access, events } = fakeAccess({ sandboxed: false, nativePreview: true, wrapCommand: () => `printf native >> ${quoteShellArg(markerPath)}` });
		rmSync(markerPath, { force: true });
		const client = new AcpClient({ ...invocation, cwd, env: { ...process.env }, handlers: {}, requestTimeoutMs: 5000, access });
		await client.start();
		await client.newSession({ cwd });
		await client.stop();
		check("disabled policy dispatches natively but still authorizes and releases",
			events.join(",") === "prepare,authorize,release" && !existsSync(markerPath));
	}

	// Fail closed: not sandboxed and native preview not permitted -> refuse, no spawn.
	{
		const { access, events } = fakeAccess({ sandboxed: false, nativePreview: false });
		const client = new AcpClient({ ...invocation, cwd, env: { ...process.env }, handlers: {}, requestTimeoutMs: 5000, access });
		let error: unknown;
		try { await client.start(); } catch (caught) { error = caught; }
		check("unsandboxed launch without native preview is refused visibly",
			error instanceof SandboxLaunchRefused && /native preview/.test(error.message)
			&& events.join(",") === "prepare,authorize,release");
	}

	// Authorize denial: refused with the access layer's reason, released, no process left.
	{
		const { access, events } = fakeAccess({ failAuthorize: "policy revision mismatch" });
		const client = new AcpClient({ ...invocation, cwd, env: { ...process.env }, handlers: {}, requestTimeoutMs: 5000, access });
		let error: unknown;
		try { await client.start(); } catch (caught) { error = caught; }
		check("authorize failure surfaces as SandboxLaunchRefused with the cause message and one release",
			error instanceof SandboxLaunchRefused && error.message === "policy revision mismatch"
			&& events.join(",") === "prepare,authorize,release");
	}

	// stop() while authorize is still in flight: no child exists yet, so stop()
	// must latch; the wrapper that arrives afterward is released, never spawned.
	{
		let entered!: () => void;
		const authorizeEntered = new Promise<void>((resolve) => { entered = resolve; });
		let releaseAuthorize!: () => void;
		const authorizeGate = new Promise<void>((resolve) => { releaseAuthorize = resolve; });
		rmSync(markerPath, { force: true });
		const { access, events } = fakeAccess({
			wrapCommand: (original) => `printf spawned >> ${quoteShellArg(markerPath)}; exec ${original}`,
			onAuthorize: async () => { entered(); await authorizeGate; },
		});
		const client = new AcpClient({ ...invocation, cwd, env: { ...process.env }, handlers: {}, requestTimeoutMs: 5000, access });
		const startPromise = client.start();
		void startPromise.catch(() => {});
		await authorizeEntered;
		const stopPromise = client.stop();
		releaseAuthorize();
		let error: unknown;
		try { await startPromise; } catch (caught) { error = caught; }
		await stopPromise;
		check("stop during authorization latches and prevents the spawn",
			error instanceof Error && /stopped before the process spawned/.test(error.message) && !existsSync(markerPath));
		check("the wrapper prepared after cancellation is released exactly once",
			events.filter((event) => event === "release").length === 1);
	}

	// Model probing goes through the same lifecycle.
	scenario(done);
	{
		const { access, events } = fakeAccess();
		const aliases = await probeVibeAliases(cwd, invocation, undefined, access);
		check("probe prepares, authorizes, discovers aliases and releases",
			aliases.includes(alias) && events.join(",") === "prepare,authorize,release");
	}
	scenario(done);
	{
		const { access } = fakeAccess({ failAuthorize: "enforcement unavailable" });
		let error: unknown;
		try { await probeVibeAliases(cwd, invocation, undefined, access); } catch (caught) { error = caught; }
		check("probe fails visibly when the sandbox refuses discovery",
			error instanceof Error && /sandbox policy/.test(error.message) && /enforcement unavailable/.test(error.message));
	}

	// Full VibeRun lifecycle with access: launch roots include supervisor socket,
	// ~/.vibe and shared skills; continuation compares generations.
	scenario([...done]);
	{
		const generation = { value: "g1" };
		const prepared: ({ cwd: string; options?: { readRoots?: string[]; writeRoots?: string[] } })[] = [];
		const { access, events } = fakeAccess({ generation: () => generation.value, onPrepare: (cwdArg, _command, options) => prepared.push({ cwd: cwdArg, options }) });
		const task = resolveSubagentTask({ task: "sandbox lifecycle", model: `vibe/${alias}` }, { cwd });
		const deps = {
			resolveInvocation: () => invocation,
			loadPreferences: () => ({ execution: { provider: "vibe", model: alias, thinkingLevel: "minimal" as const } }),
			onApprovalRequest: () => Promise.resolve(undefined),
			access,
			onStateChange: () => {},
			onLiveCountChange: () => {},
		};
		const run = new VibeRun("sandbox-run", task, cwd, deps);
		const started = await run.start();
		check("vibe run launches through the sandbox and goes idle", started.status === "idle" && events.includes("authorize"));
		const roots = prepared.at(-1)?.options;
		check("launch roots grant ~/.vibe and the supervisor socket write, exact runtime reads and shared skills",
			roots?.writeRoots?.includes(join(homedir(), ".vibe")) === true
			&& roots?.writeRoots?.some((root) => root.endsWith("control.sock")) === true
			&& roots?.readRoots?.includes(realpathSync(supervisorHelperPath())) === true
			&& roots?.readRoots?.includes(realpathSync(process.execPath)) === true
			&& roots?.readRoots?.includes(realpathSync(join(cwd, "shared"))) === true
			&& !roots.readRoots.includes(cwd));

		const continued = await run.continue("again", () => "manual", { ctx: { hasUI: false } as ExtensionContext });
		check("continuation under the same generation proceeds", continued.status === "idle"
			&& rows().filter((row) => row.promptText).length === 2);

		generation.value = "g2";
		const stale = await run.continue("third", () => "manual", { ctx: { hasUI: false } as ExtensionContext });
		check("continuation under a changed policy generation is refused as a policy failure",
			stale.status === "failed" && stale.failureKind === "policy" && /Sandbox policy changed/.test(stale.error ?? ""));
		check("the refused run released its launch", events.filter((event) => event === "release").length >= 1);
	}

	// Generation flipping during ACP configuration (between the retained-connection
	// check and the prompt) must be caught by the pre-prompt recheck.
	scenario([...done]);
	{
		const generation = { value: "g1" };
		const { access } = fakeAccess({ generation: () => generation.value });
		const task = resolveSubagentTask({ task: "pre-prompt recheck", model: `vibe/${alias}` }, { cwd });
		const run = new VibeRun("preprompt-run", task, cwd, {
			resolveInvocation: () => invocation,
			loadPreferences: () => ({ execution: { provider: "vibe", model: alias, thinkingLevel: "minimal" as const } }),
			onApprovalRequest: () => Promise.resolve(undefined),
			access,
			onStateChange: () => {},
			onLiveCountChange: () => {},
		});
		const started = await run.start();
		check("run starts idle before the flip is armed", started.status === "idle");
		let armed = false;
		const originalSet = AcpClient.prototype.setConfigOption;
		AcpClient.prototype.setConfigOption = function(sessionId, configId, value) {
			if (armed) generation.value = "g2";
			return originalSet.call(this, sessionId, configId, value);
		};
		try {
			armed = true;
			const result = await run.continue("flip mid-config", () => "manual", { ctx: { hasUI: false } as ExtensionContext });
			check("generation change during ACP configuration is refused before the prompt is sent",
				result.status === "failed" && result.failureKind === "policy" && /Sandbox policy changed/.test(result.error ?? "")
				&& !rows().some((row) => row.promptText === "Task: flip mid-config"));
		} finally {
			armed = false;
			AcpClient.prototype.setConfigOption = originalSet;
		}
	}
} finally {
	clearTimeout(timeout);
	rmSync(cwd, { recursive: true, force: true });
}

if (failures) process.exitCode = 1;
