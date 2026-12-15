import type { SessionEntry } from "@earendil-works/pi-coding-agent";

const WAIT_GUIDANCE = "Continue independent work if available. Otherwise, end your turn; you will be resumed automatically when a result arrives. Do not poll, sleep, or use any other tool to wait. Doing so can delay result delivery.";
export const BACKGROUND_GUIDANCE = `Results arrive automatically, even after you end your turn. ${WAIT_GUIDANCE}`;
export const SUBAGENT_GUIDANCE = `Subagent acceptance is not success. Results, failures, and blocking questions arrive automatically, even after you end your turn. ${WAIT_GUIDANCE}`;
export const STATUS_GUIDANCE = "For inspection only. To wait for a result, end your turn. You will be resumed automatically. Do not poll or sleep.";

export interface BackgroundDispatch {
	taskId: string;
	dispatchEntryId: string;
	toolCallId: string;
}

export function latestAssistantId(branch: readonly SessionEntry[]): string {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "message" && entry.message.role === "assistant") return entry.id;
	}
	return "";
}

interface DirectReceipt {
	toolName: string;
	details?: unknown;
}

export function readBackgroundReceipts(
	entries: readonly SessionEntry[],
	isDispatchTool: (name: string) => boolean,
	outcomeIds: (type: string, details: unknown) => string[],
) {
	const callKey = (entryId: string, callId: string) => `${entryId}:${callId}`;
	const direct = new Map<string, DirectReceipt>();
	const nested = new Set<string>();
	const delivered = new Set<string>();
	let assistantId: string | undefined;
	for (const entry of entries) {
		if (entry.type === "custom_message") {
			for (const id of outcomeIds(entry.customType, entry.details)) delivered.add(id);
		} else if (entry.type === "message") {
			const { message } = entry;
			if (message.role === "assistant") assistantId = entry.id;
			else if (message.role === "toolResult" && assistantId && !message.isError) {
				if (isDispatchTool(message.toolName)) direct.set(callKey(assistantId, message.toolCallId), message);
				// Pi records nested call status but not the nested result's receipt details.
				for (const call of message.nestedCalls?.calls ?? []) {
					if (call.status === "ok" && isDispatchTool(call.name)) nested.add(callKey(assistantId, call.id));
				}
			}
		}
	}
	return {
		acknowledged(item: BackgroundDispatch, matchesDirect?: (receipt: DirectReceipt) => boolean): boolean {
			const key = callKey(item.dispatchEntryId, item.toolCallId);
			const receipt = direct.get(key);
			return receipt ? !matchesDirect || matchesDirect(receipt) : nested.has(key);
		},
		delivered,
	};
}
