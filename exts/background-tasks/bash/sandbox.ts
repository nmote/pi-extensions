import { spawn, type ChildProcess } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:os";
import { type BashOperations, type BashToolOptions, createLocalBashOperations, getShellConfig } from "@earendil-works/pi-coding-agent";
import { denialNote, type SandboxAccess } from "../../sandbox/access.ts";
import { toolTempDir } from "../../sandbox/temp.ts";
import { pruneGroup, recordGroup } from "../../shared/bakery-groups.ts";

export type ShellSettings = Pick<BashToolOptions, "shellPath" | "commandPrefix">;

function killGroup(pid: number) {
	// On macOS a killed child can wake its waiting shell before the shell gets SIGKILL.
	if (process.platform === "darwin") {
		try { process.kill(-pid, "SIGSTOP"); } catch { /* still attempt SIGKILL */ }
	}
	try { process.kill(-pid, "SIGKILL"); } catch { /* already exited */ }
}

const active = new Set<number>();
function killActive() {
	for (const pid of active) killGroup(pid);
}

// Descendants can keep inherited pipes open. Allow 100 ms of idle time after shell exit.
function waitForShell(child: ChildProcess, onData: (data: Buffer) => void): Promise<void> {
	return new Promise((resolve, reject) => {
		let idle: NodeJS.Timeout | undefined;
		function drain() {
			idle = setTimeout(() => {
				child.stdout?.destroy();
				child.stderr?.destroy();
			}, 100);
		}
		function stream(data: Buffer) {
			idle?.refresh();
			onData(data);
		}
		child.stdout?.on("data", stream);
		child.stderr?.on("data", stream);
		child.once("error", reject);
		child.once("exit", drain);
		child.once("close", () => {
			clearTimeout(idle);
			resolve();
		});
	});
}

export function createBashOperations(settings: ShellSettings, sandbox?: SandboxAccess): BashOperations {
	if (!sandbox) return createLocalBashOperations(settings);
	return {
		async exec(command, cwd, { timeout, signal, env, onData }) {
			if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > 2_147_483_647)) {
				throw new Error("Invalid timeout: expected positive seconds within the timer limit");
			}
			if (signal?.aborted) throw new Error("aborted");
			const native = getShellConfig(settings.shellPath);
			try { await access(cwd); } catch { throw new Error(`Working directory does not exist: ${cwd}`); }
			const launch = await sandbox.prepare(cwd, command, { shell: native.shell });
			try {
				const { shell, args } = launch.sandboxed ? { shell: "/bin/sh", args: ["-c"] } : native;
				const childEnv = { ...(env ?? process.env), TMPDIR: toolTempDir() };
				// Pi's local exec awaits cwd access internally. Nothing may await between authorization and spawn.
				await launch.authorize();
				if (signal?.aborted) throw new Error("aborted");
				const argv = [...args, launch.sandboxed ? launch.command : command];
				const options = { cwd, env: childEnv, detached: true };
				// A crash between spawn and registration closes the pipe without releasing the command.
				const child = process.env.BAKERY_ID
					? spawn("/bin/sh", ["-c", 'read -r go && exec "$@" </dev/null', "bakery", shell, ...argv], options)
					: spawn(shell, argv, { ...options, stdio: ["ignore", "pipe", "pipe"] });
				const pid = child.pid;
				if (pid && !active.size) process.once("exit", killActive);
				if (pid) active.add(pid);
				const abort = () => { if (pid) killGroup(pid); };
				let timedOut = false;
				const timer = timeout === undefined ? undefined : setTimeout(() => {
					timedOut = true;
					abort();
				}, timeout * 1000);
				signal?.addEventListener("abort", abort, { once: true });
				let marker: string | undefined;
				try {
					const closed = waitForShell(child, onData);
					if (pid && child.stdin) {
						try {
							marker = recordGroup(pid, "bash");
						} catch (error) {
							child.stdin.destroy();
							await closed;
							throw error;
						}
						child.stdin.on("error", () => {}); // Early shell exit is reported by waitForShell.
						child.stdin.end("go\n");
					}
					await closed;
				} finally {
					clearTimeout(timer);
					signal?.removeEventListener("abort", abort);
					if (pid) active.delete(pid);
					if (!active.size) process.off("exit", killActive);
					if (marker) pruneGroup(marker);
				}
				if (signal?.aborted) throw new Error("aborted");
				if (timedOut) throw new Error(`timeout:${timeout}`);
				const exitCode = child.exitCode ?? (child.signalCode ? 128 + constants.signals[child.signalCode] : 1);
				const note = denialNote(launch);
				if (note) onData(Buffer.from(`\n${note}\n`));
				return { exitCode };
			} finally {
				launch.release();
			}
		},
	};
}
