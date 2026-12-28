import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AUTO_APPROVE_STATE_CHANNEL } from "../shared/subagent-protocol.ts";

export const childTools = ["read", "write", "edit", "find", "grep", "ls", "bash", "backlog", "list_models", "session_notes", "session_todos", "web_fetch"];
export const workerActions = new Set(["ask", "answer", "escalate", "suspend", "checkpoint", "finish"]);

export function workerTools(child: boolean): string[] {
	if (process.env.BAKERY_MODE === "answer") return child ? [] : ["read", "backlog", "answer", "escalate"];
	if (process.env.BAKERY_MODE !== "task") throw new Error("Invalid Bakery mode");
	return child ? childTools : [...childTools, "bash_status", "bash_cancel", "subagent", "subagent_status", "subagent_continue", "subagent_cancel", ...workerActions];
}

export function assertWorkerPolicy(pi: ExtensionAPI): void {
	let failure: string | undefined = "Bakery auto-approve unavailable";
	pi.events.emit(AUTO_APPROVE_STATE_CHANNEL, {
		respond(state: { workerReady?: boolean; workerError?: string }) {
			if (state.workerReady) failure = undefined;
			else if (state.workerError) failure = state.workerError;
		},
	});
	if (failure) throw new Error(failure);
}
