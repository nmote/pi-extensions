import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBashOperations } from "../background-tasks/bash/sandbox.ts";
import type { SandboxAccess } from "./access.ts";

// Supervised Pi sessions have no job coordinator or background Bash tools.
export function registerChildBash(pi: ExtensionAPI, sandbox: SandboxAccess): void {
	const bash = createBashToolDefinition(process.cwd());
	pi.registerTool({
		...bash, defaultActive: false,
		execute(id, input, signal, update, ctx) {
			const { shellPath, shellCommandPrefix: commandPrefix } = pi.getSettings();
			const settings = { shellPath, commandPrefix };
			const operations = createBashOperations(settings, sandbox);
			return createBashToolDefinition(ctx.cwd, { ...settings, operations }).execute(id, input, signal, update, ctx);
		},
	});
}
