import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { delimiter, isAbsolute } from "node:path";

if (typeof process.send !== "function") throw new Error("Sandbox manager requires private IPC");

// Host-side helpers must not be searched for in the policy cwd.
const searchPath = (process.env.PATH ?? "/usr/bin:/bin").split(delimiter).filter(isAbsolute);
process.env.PATH = searchPath.join(delimiter);
const policyCwd = process.argv[2];
const policyDirectory = statSync(".");

function checkCwd() {
	if (process.cwd() !== policyCwd || realpathSync.native(policyCwd) !== policyCwd) throw new Error("Sandbox policy cwd changed");
	const current = statSync(policyCwd);
	if (current.ino !== policyDirectory.ino || current.dev !== policyDirectory.dev) throw new Error("Sandbox policy cwd was replaced");
}

let manager;
let filesystemSchema;
let initializing = true;
let stopping = false;
let resetting = false;
let startupStopTimer;
const leases = new Set();
const monitorPrefix = randomUUID();
const launches = new Map();
let monitor;

// SRT 0.0.83 tags Seatbelt events with the base64 command ID. A UUID's
// 36 bytes encode without padding, so the prefix also matches the full tag.
function monitorDenials() {
	const prefix = Buffer.from(monitorPrefix).toString("base64");
	const predicate = `processID == 0 AND eventMessage CONTAINS "CMD64_${prefix}"`;
	// Diagnostics are best effort and never gate enforcement.
	let log;
	try {
		log = spawn("/usr/bin/log", ["stream", "--style", "ndjson", "--predicate", predicate], {
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch { return; }
	log.on("error", () => {});
	if (!log.stdout) return;
	const lines = createInterface({ input: log.stdout });
	lines.on("error", () => log.kill());
	lines.on("line", line => {
		let event;
		try { event = JSON.parse(line); } catch { return; } // log prints a non-JSON preamble.
		if (event?.processImagePath !== "/kernel" || event.senderImagePath !== "/System/Library/Extensions/Sandbox.kext/Contents/MacOS/Sandbox") return;
		const text = event.eventMessage;
		if (!/^Sandbox: [^\n]*?\(\d+\) deny\(\d+\) file-(?:read|write)\b/.test(text)) return;
		const tag = /\nCMD64_([A-Za-z0-9+/=]+)_END_\w+_SBX$/.exec(text)?.[1];
		const id = launches.get(tag);
		if (id !== undefined) {
			launches.delete(tag);
			send({ type: "denied", id });
		}
	});
	return log;
}

const commandId = id => `${monitorPrefix}:${id}`;
const commandTag = id => Buffer.from(commandId(id)).toString("base64");
const preparing = new Map();
const messageOf = (error) => error instanceof Error ? error.message : String(error);

function send(message) {
	if (process.connected) process.send(message, (error) => {
		if (error && process.connected) process.disconnect();
	});
}

function stop() {
	stopping = true;
	if (initializing && !startupStopTimer) {
		startupStopTimer = setTimeout(() => {
			// A stuck startup cannot have issued any wrappers.
			try { process.kill(-process.pid, "SIGKILL"); } catch { process.exit(1); }
		}, 2_000);
	}
	for (const abort of preparing.values()) abort.abort();
	void finish();
}

async function finish() {
	if (!stopping || initializing || resetting || preparing.size > 0) return;
	if (leases.size > 0 && process.connected) return;
	resetting = true;
	monitor?.kill();
	try {
		await manager?.reset();
	} catch (error) {
		send({ type: "fatal", error: `cleanup failed: ${messageOf(error)}` });
		process.exitCode = 1;
	} finally {
		if (process.connected) process.disconnect();
	}
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
	process.on(signal, () => {
		if (!stopping) send({ type: "fatal", error: `received ${signal}` });
		stop();
	});
}
process.on("disconnect", stop);

function release(id) {
	launches.delete(commandTag(id));
	if (leases.delete(id)) manager.cleanupAfterCommand();
}

async function wrap({ id, filesystem, command, shell }) {
	const abort = new AbortController();
	preparing.set(id, abort);
	try {
		if (typeof command !== "string" || command.includes("\0") || typeof shell !== "string" || !shell || shell.includes("\0")) {
			throw new Error("Invalid sandbox command or shell");
		}
		checkCwd();
		const policy = filesystemSchema.parse(filesystem);
		if (policy.disabled || policy.allowGitConfig) throw new Error("Sandbox filesystem restrictions cannot be disabled");
		let wrapped = await manager.wrapWithSandbox(command, shell, { filesystem: policy }, abort.signal, { commandId: commandId(id) });
		if (typeof wrapped !== "string" || !wrapped.trim() || wrapped === command) {
			throw new Error("Sandbox runtime did not supply an enforced wrapper");
		}
		leases.add(id);
		launches.set(commandTag(id), id);
		checkCwd();
		if (process.platform === "darwin") {
			// SRT emits a simple command starting with env; don't resolve it on the launcher's PATH.
			if (!wrapped.startsWith("env ")) throw new Error("Unexpected macOS sandbox wrapper format");
			wrapped = `/usr/bin/${wrapped}`;
		}
		send({ type: "wrapped", id, command: `exec ${wrapped}` });
	} catch (error) {
		release(id);
		send({ type: "error", id, error: messageOf(error) });
	} finally {
		preparing.delete(id);
		void finish();
	}
}

process.on("message", (message) => {
	if (message?.type === "stop") {
		stop();
	} else if (Number.isSafeInteger(message?.id)) {
		if (message.type === "release") {
			try {
				release(message.id);
				send({ type: "released", id: message.id });
			} catch (error) {
				send({ type: "error", id: message.id, error: messageOf(error) });
			}
		} else if (message.type === "wrap") {
			if (initializing || stopping) send({ type: "error", id: message.id, error: "Sandbox manager not ready" });
			else if (!preparing.has(message.id) && !leases.has(message.id)) void wrap(message);
		}
		void finish();
	}
});

const signals = ["SIGINT", "SIGTERM"];
const signalListeners = signals.map((signal) => new Set(process.listeners(signal)));
try {
	if (process.platform !== "darwin" && !process.argv[3]) throw new Error("Sandbox requires macOS");
	checkCwd();
	const { SandboxManager, FilesystemConfigSchema } = await import(process.argv[3] ?? "@anthropic-ai/sandbox-runtime");
	manager = SandboxManager;
	filesystemSchema = FilesystemConfigSchema.strict();
	if (!manager.isSupportedPlatform()) throw new Error("This platform does not support SRT");
	if (!stopping) {
		await manager.initialize({
			// In SRT 0.0.83, omitting allowedDomains opts out of network enforcement.
			network: { deniedDomains: [], allowAllUnixSockets: true },
			// macOS TLS clients need com.apple.trustd.agent for certificate verification.
			enableWeakerNetworkIsolation: true,
			filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
		});
		if (!manager.isSandboxingEnabled()) throw new Error("SRT did not enable sandboxing");
		if (process.platform === "darwin" && !process.argv[3]) monitor = monitorDenials();
	}
} catch (error) {
	send({ type: "fatal", error: messageOf(error) });
	stopping = true;
} finally {
	// SRT's signal hooks force reset; only this manager can decide when leases have drained.
	for (const [i, signal] of signals.entries()) {
		for (const listener of process.listeners(signal)) {
			if (!signalListeners[i].has(listener)) process.removeListener(signal, listener);
		}
	}
	clearTimeout(startupStopTimer);
	initializing = false;
	if (stopping) void finish();
	else send({ type: "ready" });
}
