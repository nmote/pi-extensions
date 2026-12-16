import { appendFileSync, existsSync } from "node:fs";
import { setTimeout } from "node:timers/promises";

const record = (type, data = {}) => appendFileSync("events", `${JSON.stringify({ type, pid: process.pid, ...data })}\n`);
let enabled = false;
let outstanding = 0;

export const FilesystemConfigSchema = {
	strict() { return this; },
	parse(value) {
		if (!value || !Array.isArray(value.allowWrite)) throw new Error("Invalid filesystem policy");
		return value;
	},
};

export const SandboxManager = {
	isSupportedPlatform: () => true,
	isSandboxingEnabled: () => enabled,
	async initialize(config) {
		record("initialize", { cwd: process.cwd(), network: config.network, enableWeakerNetworkIsolation: config.enableWeakerNetworkIsolation });
		process.once("SIGTERM", () => record("premature-signal-cleanup"));
		while (existsSync("hold-initialize")) await setTimeout(10);
		if (existsSync("fail-initialize")) throw new Error("Fixture init failed");
		enabled = true;
	},
	async wrapWithSandbox(command, shell, config) {
		record("wrap", { command, shell, filesystem: config.filesystem });
		if (command === "lose-manager") process.kill(process.pid, "SIGKILL");
		if (command === "fail-wrap") throw new Error("Fixture wrap failed");
		if (command === "raw-wrapper") return command;
		if (command === "hold-wrap") {
			record("holding-wrap");
			while (existsSync("hold-wrap")) await setTimeout(10);
		}
		outstanding++;
		return "env /bin/true";
	},
	cleanupAfterCommand() {
		record("release", { outstanding: --outstanding });
	},
	async reset() {
		record("reset", { outstanding });
	},
};
