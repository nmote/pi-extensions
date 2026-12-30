import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { associatedItem, AUTONOMY_PROBE } from "../backlog/association.ts";
import { backlogDir, BacklogStore, isItemId } from "../backlog/store.ts";
import { workerId } from "../backlog/task.ts";

const STATE = "autonomous";
const NUDGE = "autonomy-nudge";
const SUSPEND = "suspend";
const ERROR_LIMIT = "two consecutive provider errors";
type State = { id: string; armed?: true; previousError?: true; stopped?: string; errorLimit?: true };

function nudge(id: string, content?: string) {
	return {
		customType: NUDGE,
		details: { id },
		content: content ?? `Autonomous mode is active for backlog item ${id}. Read the item and continue authorized work until it is done. This grants no additional approvals. A progress summary is not a stopping point. If blocked, pursue other authorized work on the objective. Only if none can proceed, use suspend and explain the blocker.`,
		display: true,
	};
}

async function stopReason(id: string): Promise<string | undefined> {
	try {
		const { items, errors } = await new BacklogStore(backlogDir()).load(new Set([id]));
		const status = items.get(id)?.item.status;
		if (!status) return errors.get(id) ?? "item not found";
		if (status === "done" || status === "dropped") return status;
	} catch (error) {
		return `cannot read backlog: ${error}`;
	}
}

export default function autonomous(pi: ExtensionAPI) {
	const worker = workerId();
	const reminder = worker ? `Continue authorized work on #${worker}. If complete, call finish. If blocked, request any needed decision. Call suspend only when waiting on a requested reply, Inbox answer, child or prerequisite with no independent work left.` : undefined;
	pi.registerMessageRenderer<{ id: string }>(NUDGE, (message, { expanded, outputPad, keyHint }, theme) => {
		const id = message.details?.id;
		if (!isItemId(id) || typeof message.content !== "string") return undefined;
		const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
		const hint = expanded ? "" : ` ${keyHint("app.tools.expand", "to expand")}`;
		box.addChild(new Text(theme.bold(`Autonomy nudge · ${id}`) + hint, 0, 0));
		if (expanded) box.addChild(new Text(theme.fg("customMessageText", message.content), 0, 0));
		return box;
	});

	let state: State | undefined;
	let pendingErrorStop: State | undefined;
	let startRequest = 0;
	let userPrompt = false;
	let outstanding = () => false;
	const unsubscribe = pi.events.on("subagents:work-probe", (probe) => { outstanding = probe as () => boolean; });
	const unsubscribeAutonomy = pi.events.on(AUTONOMY_PROBE, (probe) => {
		if (state && !state.stopped) (probe as () => void)();
	});
	pi.on("session_shutdown", () => {
		startRequest++;
		unsubscribe();
		unsubscribeAutonomy();
	});

	function refresh(ctx: ExtensionContext) {
		const active = state && !state.stopped && !state.armed;
		const label = state?.armed ? "autonomy armed" : "autonomous";
		let status = state && !state.stopped ? label : undefined;
		if (state?.errorLimit) status = "Autonomy aborted";
		ctx.ui.setStatus(STATE, status);
		if (worker) return; // Bakery owns its own suspend tool and loadout.
		const tools = pi.getActiveTools();
		if (active && !tools.includes(SUSPEND)) pi.setActiveTools([...tools, SUSPEND]);
		if (!active && tools.includes(SUSPEND)) pi.setActiveTools(tools.filter((name) => name !== SUSPEND));
	}

	function stop(ctx: ExtensionContext, reason: string, errorLimit?: true) {
		startRequest++;
		if (!state || state.stopped) return;
		state = { id: state.id, stopped: reason, ...(errorLimit && { errorLimit }) };
		pi.appendEntry(STATE, state);
		refresh(ctx);
		ctx.ui.notify(`Autonomy stopped for ${state.id}: ${reason}`, "info");
	}

	function restore(ctx: ExtensionContext, reload: boolean) {
		startRequest++;
		const entry = ctx.sessionManager.getBranch().reverse().find((e) => e.type === "custom" && e.customType === STATE);
		state = entry?.type === "custom" ? entry.data as State : undefined;
		if (state && !isItemId(state.id)) state = undefined;
		if (state && !state.stopped && !reload) stop(ctx, "session restored");
		else if (state && !state.stopped && associatedItem(ctx.sessionManager) !== state.id) stop(ctx, "backlog association changed");
		else refresh(ctx);
	}
	pi.on("session_start", (event, ctx) => restore(ctx, event.reason === "reload"));
	pi.on("session_tree", (_, ctx) => restore(ctx, false));

	pi.registerCommand("autonomous", {
		description: "Enable autonomy for the associated backlog item on this run or your next prompt",
		async handler(args, ctx) {
			if (args.trim()) return ctx.ui.notify("/autonomous takes no arguments. Use /backlog <id> to associate an item.", "error");
			const id = associatedItem(ctx.sessionManager);
			if (!id) return ctx.ui.notify("No backlog item associated with this session. Use /backlog <id> first.", "error");
			const idle = ctx.isIdle();
			const request = ++startRequest;
			const reason = await stopReason(id);
			if (request !== startRequest) return;
			if (associatedItem(ctx.sessionManager) !== id) return ctx.ui.notify("Backlog association changed. Retry /autonomous.", "warning");
			if (reason) return ctx.ui.notify(`Cannot start autonomy for ${id}: ${reason}`, "warning");
			if (ctx.hasPendingMessages()) return ctx.ui.notify("Wait for queued messages before enabling autonomy.", "warning");
			if (idle !== ctx.isIdle() || (!idle && (!ctx.signal || ctx.signal.aborted))) {
				return ctx.ui.notify("Cannot enable autonomy during a run transition. Try again.", "warning");
			}
			const arm = idle && !outstanding();
			state = arm ? { id, armed: true } : { id };
			pi.appendEntry(STATE, state);
			refresh(ctx);
			ctx.ui.notify(arm ? `Autonomy armed for ${id}. Send your prompt to start.` : `Autonomy active for ${id}.`, "info");
		},
	});
	pi.registerCommand("pause", {
		description: "Stop autonomous nudges without interrupting current work",
		async handler(_, ctx) { stop(ctx, "paused by user"); },
	});
	if (worker) {
		pi.on("tool_result", (event, ctx) => {
			if (!event.isError && (event.toolName === "finish" || event.toolName === "suspend") &&
				(event.details as { terminal?: boolean } | undefined)?.terminal) {
				stop(ctx, event.toolName);
			}
		});
	} else pi.registerTool({
		name: SUSPEND,
		label: "Stop autonomy",
		defaultActive: false,
		description: "Stop autonomous mode only for a genuine blocker that prevents all useful authorized work on the objective. Try independent work first. Do not stop for milestones, summaries, recoverable failures or pending jobs. Explain the blocker to the user.",
		parameters: Type.Object({ reason: Type.String() }),
		async execute(_, { reason }, _signal, _update, ctx) {
			stop(ctx, reason.trim() || "agent requested a stop");
			return { content: [{ type: "text", text: "Autonomy stopped. Explain the blocker to the user." }], details: undefined };
		},
	});

	pi.on("session_compact", () => {
		if (!state || state.stopped || state.armed) return;
		const checkpoint = "Before resuming work, step back and reconsider your approach in light of the original objective. " +
			"Are recent changes making subsequent progress easier, or accumulating more work of the same kind? " +
			"Would you choose this approach if starting fresh today? Continue with the current approach if it remains the best one.";
		pi.sendMessage(nudge(state.id, checkpoint), { deliverAs: "steer" });
	});
	pi.on("input", (event) => {
		userPrompt = event.source !== "extension";
	});
	pi.on("before_agent_start", async (event, ctx) => {
		if (!state?.armed || !userPrompt || event.messageType !== "user") return;
		const armed = state;
		const reason = await stopReason(armed.id);
		if (state !== armed) return;
		if (associatedItem(ctx.sessionManager) !== armed.id) return stop(ctx, "backlog association changed");
		if (reason) return stop(ctx, reason);
		state = { id: armed.id };
		pi.appendEntry(STATE, state);
		refresh(ctx);
		return { message: nudge(state.id, reminder) };
	});
	// Only settlement reports aborts during boundary handlers. Queued work can start first.
	function finishErrorStop(ctx: ExtensionContext) {
		if (pendingErrorStop && state === pendingErrorStop) stop(ctx, ERROR_LIMIT, true);
		pendingErrorStop = undefined;
	}
	pi.on("agent_start", (_, ctx) => finishErrorStop(ctx));
	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted) stop(ctx, "interrupted");
		finishErrorStop(ctx);
	});
	pi.on("agent_before_settle", async (event, ctx) => {
		if (!state || state.stopped || state.armed) return;
		if (event.outcome === "aborted") return stop(ctx, "interrupted");
		const failed = event.outcome === "error";
		if (failed && state.previousError) {
			pendingErrorStop = state;
			return;
		}
		const current = state;
		const reason = await stopReason(current.id);
		if (state !== current || ctx.signal?.aborted) return;
		if (associatedItem(ctx.sessionManager) !== current.id) return stop(ctx, "backlog association changed");
		if (reason) return stop(ctx, reason);
		if (failed !== !!state.previousError) {
			state = failed ? { id: current.id, previousError: true } : { id: current.id };
			pi.appendEntry(STATE, state);
		}
		if (event.continue || event.context.pendingMessages.length || ctx.hasPendingMessages() || outstanding()) return;
		return { entries: [...event.entries, { type: "custom_message", ...nudge(current.id, reminder) }], continue: true };
	});
}
