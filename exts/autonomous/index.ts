import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { backlogDir, BacklogStore, isItemId } from "../backlog/store.ts";

const STATE = "autonomous";
const NUDGE = "autonomy-nudge";
const ESCAPE = "autonomy_escape";
type State = { id: string; armed?: true; stopped?: string };

function nudge(id: string) {
	return {
		customType: NUDGE,
		details: { id },
		content: `Autonomous mode is active for backlog item ${id}. Read the item and continue authorized work until it is done. This grants no additional approvals. A progress summary is not a stopping point. If blocked, pursue other authorized work on the objective. Only if none can proceed, use autonomy_escape and explain the blocker.`,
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
	let startRequest = 0;
	let userPrompt = false;
	let outstanding = () => false;
	const unsubscribe = pi.events.on("subagents:work-probe", (probe) => { outstanding = probe as () => boolean; });
	pi.on("session_shutdown", () => {
		startRequest++;
		unsubscribe();
	});

	function refresh(ctx: ExtensionContext) {
		const active = state && !state.stopped && !state.armed;
		const label = state?.armed ? "autonomy armed" : "autonomous";
		ctx.ui.setStatus(STATE, state && !state.stopped ? `${label}: ${state.id}` : undefined);
		const tools = pi.getActiveTools();
		if (active && !tools.includes(ESCAPE)) pi.setActiveTools([...tools, ESCAPE]);
		if (!active && tools.includes(ESCAPE)) pi.setActiveTools(tools.filter((name) => name !== ESCAPE));
	}

	function stop(ctx: ExtensionContext, reason: string) {
		startRequest++;
		if (!state || state.stopped) return;
		state = { id: state.id, stopped: reason };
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
		else refresh(ctx);
	}
	pi.on("session_start", (event, ctx) => restore(ctx, event.reason === "reload"));
	pi.on("session_tree", (_, ctx) => restore(ctx, false));

	pi.registerCommand("autonomous", {
		description: "Enable autonomy for the current run or your next prompt: /autonomous <id>",
		async handler(args, ctx) {
			const id = args.trim();
			if (!isItemId(id)) {
				const status = state ? `${state.id}: ${state.stopped ?? (state.armed ? "armed" : "active")}` : "inactive";
				return ctx.ui.notify(`Autonomy ${status}. Usage: /autonomous <id>`, "info");
			}
			const idle = ctx.isIdle();
			const request = ++startRequest;
			const reason = await stopReason(id);
			if (request !== startRequest) return;
			if (reason) return ctx.ui.notify(`Cannot start autonomy for ${id}: ${reason}`, "warning");
			if (ctx.hasPendingMessages()) return ctx.ui.notify("Wait for queued messages before enabling autonomy.", "warning");
			if (idle !== ctx.isIdle() || (!idle && (!ctx.signal || ctx.signal.aborted))) {
				return ctx.ui.notify("Cannot enable autonomy during a run transition. Try again.", "warning");
			}
			state = idle ? { id, armed: true } : { id };
			pi.appendEntry(STATE, state);
			refresh(ctx);
			ctx.ui.notify(idle ? `Autonomy armed for ${id}. Send your prompt to start.` : `Autonomy active for ${id}.`, "info");
		},
	});
	pi.registerCommand("pause", {
		description: "Stop autonomous nudges without interrupting current work",
		async handler(_, ctx) { stop(ctx, "paused by user"); },
	});
	pi.registerTool({
		name: ESCAPE,
		label: "Stop autonomy",
		defaultActive: false,
		description: "Stop autonomous mode only for a genuine blocker that prevents all useful authorized work on the objective. Try independent work first. Do not stop for milestones, summaries, recoverable failures or pending jobs. Explain the blocker to the user.",
		parameters: Type.Object({ reason: Type.String() }),
		async execute(_, { reason }, _signal, _update, ctx) {
			stop(ctx, reason.trim() || "agent requested a stop");
			return { content: [{ type: "text", text: "Autonomy stopped. Explain the blocker to the user." }], details: undefined };
		},
	});

	pi.on("input", (event, ctx) => {
		userPrompt = event.source !== "extension";
		if (userPrompt && !state?.armed && event.streamingBehavior !== "steer") stop(ctx, "user input");
	});
	pi.on("before_agent_start", async (event, ctx) => {
		if (!state?.armed || !userPrompt || event.messageType !== "user") return;
		const armed = state;
		const reason = await stopReason(armed.id);
		if (state !== armed) return;
		if (reason) return stop(ctx, reason);
		state = { id: armed.id };
		pi.appendEntry(STATE, state);
		refresh(ctx);
		return { message: nudge(state.id) };
	});
	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted) stop(ctx, "interrupted");
	});
	pi.on("agent_before_settle", async (event, ctx) => {
		if (!state || state.stopped || state.armed) return;
		if (event.outcome !== "completed") return stop(ctx, event.outcome);
		const current = state;
		const reason = await stopReason(current.id);
		if (state !== current || ctx.signal?.aborted) return;
		if (reason) return stop(ctx, reason);
		if (event.continue || event.context.pendingMessages.length || ctx.hasPendingMessages() || outstanding()) return;
		return { entries: [...event.entries, { type: "custom_message", ...nudge(current.id) }], continue: true };
	});
}
